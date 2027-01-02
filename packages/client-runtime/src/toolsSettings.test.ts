import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  requiredScopesForServerSettingsPatch,
  type McpServerTransport,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  canSwitchThreadTools,
  mcpServerRows,
  mcpServersAccess,
  removeMcpServerPatch,
  saveMcpServerPatch,
  switchMcpServerPatch,
  threadMcpServers,
  withThreadMcpServer,
} from "./toolsSettings.ts";

const projectId = ProjectId.make("project-1");
const otherProject = ProjectId.make("project-2");
const command: McpServerTransport = { type: "stdio", command: "npx", args: [], env: [] };
const url: McpServerTransport = { type: "http", url: "https://mcp.example.com/mcp", headers: [] };
const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
  mcpServers: {
    docs: { enabled: true, transport: command },
    linear: { enabled: true, transport: url },
  },
  eagerMcpServers: ["docs", "linear"],
  projectSettingsOverrides: {
    [projectId]: {
      defaultAutoPull: true,
      mcpServers: {
        docs: { enabled: false },
        own: { enabled: true, transport: command, eager: true },
      },
    },
    [otherProject]: { defaultAutoPull: false },
  },
});

it.each([
  [{ supported: false }, "unsupported"],
  [{ blocked: true }, "read-only"],
  [{ canWriteSettings: false }, "read-only"],
  [{ canManageProviders: false }, "switch"],
  [{}, "manage"],
] as const)("access with %o is %s", (given, access) => {
  const all = {
    supported: true,
    canWriteSettings: true,
    canManageProviders: true,
    blocked: false,
  };
  expect(mcpServersAccess({ ...all, ...given })).toBe(access);
});

describe("settings patches", () => {
  const rows = (next: ServerSettings, project: ProjectId | null) =>
    mcpServerRows(next, project).map(({ name, enabled, eager, source }) => [
      name,
      enabled,
      eager,
      source,
    ]);

  it("lists a project's own, switched and inherited servers", () => {
    expect(rows(settings, null)).toEqual([
      ["docs", true, true, "environment"],
      ["linear", true, false, "environment"],
    ]);
    expect(rows(settings, projectId)).toEqual([
      ["docs", false, true, "switched"],
      ["linear", true, false, "environment"],
      ["own", true, true, "project"],
    ]);
  });

  it("changes one environment server and nothing else", () => {
    const saved = applyServerSettingsPatch(
      settings,
      saveMcpServerPatch(settings, null, "docs", {
        enabled: true,
        transport: { ...command, command: "bunx" },
        eager: false,
      }),
    );
    expect(saved).toEqual({
      ...settings,
      mcpServers: {
        ...settings.mcpServers,
        docs: { enabled: true, transport: { ...command, command: "bunx" } },
      },
      eagerMcpServers: ["linear"],
    });
    const removed = applyServerSettingsPatch(
      settings,
      removeMcpServerPatch(settings, null, "linear"),
    );
    expect(removed).toEqual({
      ...settings,
      mcpServers: { docs: settings.mcpServers.docs },
      eagerMcpServers: ["docs"],
    });
  });

  it("changes one project server and keeps the project's other overrides and servers", () => {
    const off = applyServerSettingsPatch(
      settings,
      switchMcpServerPatch(settings, projectId, "own", false),
    );
    expect(off).toEqual({
      ...settings,
      projectSettingsOverrides: {
        ...settings.projectSettingsOverrides,
        [projectId]: {
          defaultAutoPull: true,
          mcpServers: {
            docs: { enabled: false },
            own: { enabled: false, transport: command, eager: true },
          },
        },
      },
    });
    const followed = applyServerSettingsPatch(
      settings,
      removeMcpServerPatch(settings, projectId, "docs"),
    );
    expect(followed.projectSettingsOverrides[projectId]).toEqual({
      defaultAutoPull: true,
      mcpServers: { own: { enabled: true, transport: command, eager: true } },
    });
    expect(followed.mcpServers).toEqual(settings.mcpServers);
  });

  it("switches with settings:write alone, in either scope", () => {
    for (const project of [null, projectId]) {
      expect(
        requiredScopesForServerSettingsPatch(
          switchMcpServerPatch(settings, project, "docs", false),
        ),
      ).toEqual(["settings:write"]);
    }
  });
});

describe("thread switches", () => {
  const list = {
    mcpServers: [
      {
        name: "docs",
        summary: "npx",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: true,
        unavailable: "DOCS_KEY is not set.",
      },
    ],
  } as const;

  it("shows the thread's current switch and no reason for a server it turned off", () => {
    expect(threadMcpServers(list, { mcpServers: { docs: false } })).toEqual([
      { name: "docs", summary: "npx", settingsEnabled: true, enabled: false, switched: true },
    ]);
    expect(threadMcpServers(list, undefined)[0]).toMatchObject({
      enabled: true,
      switched: false,
      unavailable: "DOCS_KEY is not set.",
    });
  });

  it("replaces one switch, and drops it once it matches settings", () => {
    const docs = { name: "docs", settingsEnabled: true };
    const overrides = { mcpServers: { linear: false }, skills: { review: false } };
    const off = withThreadMcpServer(overrides, docs, false);
    expect(off).toEqual({
      mcpServers: { linear: false, docs: false },
      skills: { review: false },
    });
    expect(withThreadMcpServer(off, docs, true)).toEqual(overrides);
    expect(withThreadMcpServer({ mcpServers: { docs: false } }, docs, true)).toEqual({});
  });

  it.each([
    [{}, true],
    [{ runs: [{ status: "completed" }, { status: "failed" }] }, true],
    [{ runs: [{ status: "completed" }, { status: "queued" }] }, false],
    [{ runs: [{ status: "waiting" }] }, false],
    [{ runtimeRequests: [{ status: "resolved" }] }, true],
    [{ runtimeRequests: [{ status: "pending" }] }, false],
  ] as const)("a thread with %o can switch: %s", (work, allowed) => {
    expect(canSwitchThreadTools({ runs: [], runtimeRequests: [], ...work })).toBe(allowed);
  });
});
