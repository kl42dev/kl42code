// @effect-diagnostics nodeBuiltinImport:off -- Temporary fixture setup for driver context-file table checks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  contextFileRuleNames,
  resolveContextFiles,
} from "@t3tools/provider-core/server/contextFiles";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

const CLAUDE_ENTRIES = [
  ["user", "~/.claude/CLAUDE.md", "conditional"],
  ["ancestor", "repo/CLAUDE.md", "conditional"],
  ["cwd", "repo/sub/CLAUDE.md", "conditional"],
  ["cwd", "repo/sub/.claude/rules/style.md", "conditional"],
] as const;

const EXPECTED_DRIVERS = [
  { driverKind: "claudeAgent", status: "partial", expectedFiles: CLAUDE_ENTRIES },
  { driverKind: "omlx", status: "partial", expectedFiles: CLAUDE_ENTRIES },
  {
    driverKind: "codex",
    status: "partial",
    expectedFiles: [
      ["user", "~/.codex/AGENTS.md", "expected"],
      ["ancestor", "repo/AGENTS.md", "expected"],
      ["cwd", "repo/sub/AGENTS.md", "expected"],
    ],
  },
  {
    driverKind: "omp",
    status: "partial",
    expectedFiles: [
      ["user", "~/.omp/agent/AGENTS.md", "conditional"],
      ["ancestor", "repo/AGENTS.md", "conditional"],
    ],
  },
  {
    driverKind: "cursor",
    status: "partial",
    expectedFiles: [
      ["cwd", "repo/sub/AGENTS.md", "conditional"],
      ["cwd", "repo/sub/.cursor/rules/team.mdc", "conditional"],
    ],
  },
  { driverKind: "antigravity", status: "unknown", expectedFiles: [] },
  { driverKind: "pi", status: "unknown", expectedFiles: [] },
  { driverKind: "opencode", status: "unknown", expectedFiles: [] },
  { driverKind: "grok", status: "unknown", expectedFiles: [] },
  { driverKind: "kiro", status: "unknown", expectedFiles: [] },
  { driverKind: "muse", status: "unknown", expectedFiles: [] },
  { driverKind: "fx", status: "unknown", expectedFiles: [] },
  { driverKind: "acpRegistry", status: "unknown", expectedFiles: [] },
] as const;

async function writeFixtureFile(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

describe("built-in driver contextFiles declarations", () => {
  it("declares contextFiles on every production driver", () => {
    const actualKinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind).toSorted();
    const expectedKinds = EXPECTED_DRIVERS.map((row) => row.driverKind).toSorted();
    expect(actualKinds).toEqual(expectedKinds);

    for (const driver of BUILT_IN_DRIVERS) {
      expect(driver.contextFiles).toBeDefined();
    }
    const claude = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "claudeAgent");
    const omlx = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "omlx");
    expect(omlx?.contextFiles).toBe(claude?.contextFiles);
    expect(contextFileRuleNames(claude!.contextFiles!)).toEqual([
      "CLAUDE.md",
      ".claude/rules/**/*.md",
    ]);
  });

  it.effect.each(EXPECTED_DRIVERS)(
    "resolves context files directly from the $driverKind driver declaration",
    ({ driverKind, status, expectedFiles }) =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-driver-ctx-"));
          return NodeFSP.realpath(dir);
        }),
        (root) =>
          Effect.gen(function* () {
            const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === driverKind);
            const home = NodePath.join(root, "home");
            const systemRoot = NodePath.join(root, "system");
            const repo = NodePath.join(root, "repo");
            const cwd = NodePath.join(repo, driverKind === "omp" ? ".scratch" : "sub");
            const ompSettings = NodePath.join(cwd, ".omp", "settings.json");

            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
              await writeFixtureFile(NodePath.join(systemRoot, "CLAUDE.md"), "managed claude");
              await writeFixtureFile(NodePath.join(home, ".claude", "CLAUDE.md"), "user claude");
              await writeFixtureFile(NodePath.join(home, ".codex", "AGENTS.md"), "user codex");
              await writeFixtureFile(NodePath.join(home, ".omp", "agent", "AGENTS.md"), "user omp");
              await writeFixtureFile(NodePath.join(repo, ".omp", "AGENTS.md"), "outer omp rules");
              await writeFixtureFile(ompSettings, "{}");
              await writeFixtureFile(NodePath.join(repo, "CLAUDE.md"), "repo claude");
              await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "repo agents");
              await writeFixtureFile(NodePath.join(cwd, "CLAUDE.md"), "sub claude");
              await writeFixtureFile(
                NodePath.join(cwd, ".claude", "settings.json"),
                JSON.stringify({ claudeMdExcludes: ["**/.claude/rules/style.md"] }),
              );
              await writeFixtureFile(NodePath.join(cwd, "AGENTS.md"), "sub agents");
              await writeFixtureFile(
                NodePath.join(cwd, ".claude", "rules", "style.md"),
                "claude rule",
              );
              await writeFixtureFile(
                NodePath.join(cwd, ".cursor", "rules", "team.mdc"),
                "cursor rule",
              );
            });

            const platform = yield* HostProcess.Platform;
            const list = resolveContextFiles({
              cwd,
              homeDirectory: home,
              platform,
              declaration: driver!.contextFiles!,
              systemRoots: [systemRoot],
              includeHostEntries: true,
            });

            const scopedPaths = (result: Effect.Success<typeof list>) =>
              result.files.map(({ scope, path, applicability }) => [
                scope,
                path.startsWith("~/")
                  ? path
                  : NodePath.relative(root, path).split(NodePath.sep).join("/"),
                applicability,
              ]);
            const result = yield* list;
            expect(scopedPaths(result)).toEqual(platform === "linux" ? expectedFiles : []);
            expect(result.unavailableReason).toBe(
              platform !== "linux" && expectedFiles.length > 0 ? "unsupported-platform" : undefined,
            );
            expect(result.ruleUnknown).toBe(true);
            expect(driver?.contextFiles?.status).toBe(status);

            if (driverKind === "omp" && platform === "linux") {
              yield* Effect.promise(() => NodeFSP.unlink(ompSettings));
              expect(scopedPaths(yield* list)).toEqual([
                ["user", "~/.omp/agent/AGENTS.md", "conditional"],
                ["ancestor", "repo/.omp/AGENTS.md", "conditional"],
              ]);
              yield* Effect.promise(() =>
                writeFixtureFile(NodePath.join(cwd, ".omp", "AGENTS.md"), ""),
              );
              expect(scopedPaths(yield* list)).toEqual(expectedFiles);
            }
          }),
        (dir) =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })).pipe(
            Effect.ignore,
          ),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
