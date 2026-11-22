// @effect-diagnostics nodeBuiltinImport:off -- Temporary fixture setup for driver context-file table checks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { resolveContextFiles } from "@t3tools/provider-core/server/contextFiles";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

const EXPECTED_DRIVERS = [
  {
    driverKind: "claudeAgent",
    status: "partial",
    ruleUnknown: true,
    expectedBasenames: ["CLAUDE.md", "CLAUDE.md", "CLAUDE.md", "CLAUDE.md", "style.md"],
  },
  {
    driverKind: "omlx",
    status: "partial",
    ruleUnknown: true,
    expectedBasenames: ["CLAUDE.md", "CLAUDE.md", "CLAUDE.md", "CLAUDE.md", "style.md"],
  },
  {
    driverKind: "codex",
    status: "partial",
    ruleUnknown: true,
    expectedBasenames: ["AGENTS.md", "AGENTS.md", "AGENTS.md"],
  },
  {
    driverKind: "omp",
    status: "known",
    ruleUnknown: false,
    expectedBasenames: ["AGENTS.md", "AGENTS.md", "AGENTS.md"],
  },
  {
    driverKind: "cursor",
    status: "partial",
    ruleUnknown: true,
    expectedBasenames: ["AGENTS.md", "team.mdc"],
  },
  { driverKind: "antigravity", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "pi", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "opencode", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "grok", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "kiro", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "muse", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "fx", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
  { driverKind: "acpRegistry", status: "unknown", ruleUnknown: true, expectedBasenames: [] },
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
  });

  it.effect.each(EXPECTED_DRIVERS)(
    "resolves context files directly from the $driverKind driver declaration",
    ({ driverKind, status, ruleUnknown, expectedBasenames }) =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-driver-ctx-"));
          return NodeFSP.realpath(dir);
        }),
        (root) =>
          Effect.gen(function* () {
            const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === driverKind);
            expect(driver?.contextFiles?.status).toBe(status);

            const home = NodePath.join(root, "home");
            const systemRoot = NodePath.join(root, "system");
            const repo = NodePath.join(root, "repo");
            const cwd = NodePath.join(repo, "sub");

            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
              await writeFixtureFile(NodePath.join(systemRoot, "CLAUDE.md"), "managed claude");
              await writeFixtureFile(NodePath.join(home, ".claude", "CLAUDE.md"), "user claude");
              await writeFixtureFile(NodePath.join(home, ".codex", "AGENTS.md"), "user codex");
              await writeFixtureFile(NodePath.join(home, ".omp", "agent", "AGENTS.md"), "user omp");
              await writeFixtureFile(NodePath.join(repo, "CLAUDE.md"), "repo claude");
              await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "repo agents");
              await writeFixtureFile(NodePath.join(cwd, "CLAUDE.md"), "sub claude");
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

            const result = yield* resolveContextFiles({
              cwd,
              homeDirectory: home,
              platform: yield* HostProcess.Platform,
              declaration: driver!.contextFiles!,
              systemRoots: [systemRoot],
              includeHostEntries: true,
            });

            expect(result.ruleUnknown).toBe(ruleUnknown);
            expect(result.files.map((file) => NodePath.basename(file.path))).toEqual(
              expectedBasenames,
            );
          }),
        (dir) =>
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })).pipe(
            Effect.ignore,
          ),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
