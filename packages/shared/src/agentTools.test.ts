import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type McpServerConfig,
  type McpServerProjectOverridesPatch,
  ProjectId,
  requiredScopesForServerSettingsPatch,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isPlainTextMcpCredential,
  mcpServerStartsEagerly,
  mcpServerTransportSummary,
  mcpServerUrlProblem,
  onlyOffToolOverrides,
  threadToolOverridesEqual,
} from "./agentTools.ts";
import { resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");
const http = (url: string): McpServerConfig => ({
  enabled: true,
  transport: { type: "http", url, headers: [] },
});
const linear = http("https://mcp.linear.app/mcp");
const command = (name: string): McpServerConfig => ({
  enabled: true,
  transport: { type: "stdio", command: name, args: [], env: [] },
});

describe("MCP server settings", () => {
  it("merges a project's servers by name over the environment's", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { linear, supabase: command("env"), sentry: linear },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            supabase: command("project"),
            sentry: { enabled: false },
            // Switches for servers the environment doesn't have, one of them an inherited object key.
            removed: { enabled: true },
            constructor: { enabled: true },
            playwright: command("playwright"),
          },
        },
      },
    };
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.sources.mcpServers).toBe("project");
    expect(resolved.settings.mcpServers).toEqual({
      linear,
      supabase: command("project"),
      sentry: { ...linear, enabled: false },
      playwright: command("playwright"),
    });
  });

  it("patches servers by name and keeps what an older client leaves out", () => {
    const patch = (settings: ServerSettings, next: ServerSettingsPatch) =>
      applyServerSettingsPatch(settings, next);
    const project = (settings: ServerSettings) => settings.projectSettingsOverrides[projectId];
    let settings = patch(DEFAULT_SERVER_SETTINGS, {
      mcpServers: { linear, tools: command("tools") },
      projectSettingsOverrides: { [projectId]: { mcpServers: { own: command("own") } } },
    });
    settings = patch(settings, {
      mcpServers: { linear: { enabled: false }, tools: null, unknown: { enabled: true } },
    });
    expect(settings.mcpServers).toEqual({ linear: { ...linear, enabled: false } });

    const newerSetting = { futureSetting: { kept: true } };
    const stored: ServerSettings = {
      ...settings,
      projectSettingsOverrides: {
        [projectId]: { ...project(settings), ...newerSetting },
      },
    };
    const edited = patch(stored, {
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(project(edited)).toEqual({
      futureSetting: { kept: true },
      defaultAutoPull: true,
      mcpServers: { own: command("own") },
    });
    const switched = patch(edited, {
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { own: { enabled: false }, linear: { enabled: true } } },
      },
    });
    expect(project(switched)?.mcpServers).toEqual({
      own: { ...command("own"), enabled: false },
      linear: { enabled: true },
    });
    // An older client sends null once every setting it knows is gone.
    const cleared = patch(switched, { projectSettingsOverrides: { [projectId]: null } });
    expect(project(cleared)?.mcpServers).toEqual(project(switched)?.mcpServers);
    const removed = patch(cleared, {
      projectSettingsOverrides: { [projectId]: { mcpServers: { own: null, linear: null } } },
    });
    expect(project(removed)).toBeUndefined();
  });

  it("needs provider authority to define or remove a server and settings authority to switch one", () => {
    const scopes = requiredScopesForServerSettingsPatch;
    const project = (mcpServers: McpServerProjectOverridesPatch) => ({
      projectSettingsOverrides: { [projectId]: { mcpServers } },
    });
    const both = [AuthSettingsWriteScope, AuthProvidersManageScope];
    for (const servers of [{ linear }, { linear: null }]) {
      expect(scopes({ mcpServers: servers })).toEqual(both);
      expect(scopes(project(servers))).toEqual(both);
    }
    expect(scopes({ mcpServers: { linear: { enabled: false } } })).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(scopes(project({ linear: { enabled: false } }))).toEqual([AuthSettingsWriteScope]);
    expect(scopes({ eagerMcpServers: ["linear"] })).toEqual(both);
    expect(scopes({ eagerMcpServers: [] })).toEqual(both);
    expect(scopes(project({ linear: { enabled: true, eager: true } }))).toEqual(both);
  });

  it("lets a project's own server choose its startup", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      eagerMcpServers: ["a", "b"],
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: { a: { ...command("a"), eager: false }, b: { enabled: true, eager: false } },
        },
      },
    };
    expect(mcpServerStartsEagerly(settings, projectId, "a")).toBe(false);
    expect(mcpServerStartsEagerly(settings, projectId, "b")).toBe(true);
    expect(mcpServerStartsEagerly(settings, null, "a")).toBe(true);
  });
});

it.each([
  ["https://mcp.example.com/mcp", null],
  ["https://192.168.1.4/mcp", null],
  ["http://localhost:3000/mcp", null],
  ["http://127.0.0.1/mcp", null],
  ["http://[::1]:8080/mcp", null],
  ["http://mcp.example.com/mcp", "url-insecure"],
  ["http://192.168.1.4/mcp", "url-insecure"],
  ["http://100.64.0.7:3000/mcp", "url-insecure"],
  ["http://localhost.example.com/mcp", "url-insecure"],
  ["http://192.168.1.4/${TENANT}", "url-insecure"],
  ["https://user:pass@example.com/mcp", "url-credentials"],
  ["https://${USER}:${PASS}@example.com/mcp", "url-credentials"],
  ["ftp://example.com", "url-invalid"],
  ["not a url", "url-invalid"],
  ["https://example.com:${PORT}/${TENANT}", null],
  // The host or scheme isn't known until the reference is filled in, and is checked then.
  ["http://${HOST}/mcp", null],
  ["${BASE_URL}/mcp", null],
] as const)("checks the MCP URL %s", (url, problem) => {
  expect(mcpServerUrlProblem(url)).toBe(problem);
});

it.each([
  ["Authorization", "Bearer abc", true],
  ["Authorization", "Bearer ${TOKEN}", false],
  ["GITHUB_TOKEN", "ghp_abc", true],
  ["X-Api-Key", "abc", true],
  ["GITHUB_TOKEN", "${GITHUB_TOKEN:-ghp_abc}", true],
  ["LOG_LEVEL", "debug", false],
] as const)("flags plain text %s=%s as %s", (name, value, flagged) => {
  expect(isPlainTextMcpCredential({ name, value, sensitive: false })).toBe(flagged);
  expect(isPlainTextMcpCredential({ name, value, sensitive: true })).toBe(false);
});

it("shows a URL without its credentials or query", () => {
  const { transport } = http("https://user:pass@example.com/mcp?token=secret#part");
  expect(mcpServerTransportSummary(transport)).toBe("https://example.com/mcp");
});

it("compares thread switches by content and lets only off ones leave the project", () => {
  expect(
    threadToolOverridesEqual(
      { mcpServers: { a: true, b: false } },
      { mcpServers: { b: false, a: true }, skills: {} },
    ),
  ).toBe(true);
  expect(threadToolOverridesEqual({ mcpServers: { a: true } }, { skills: { a: true } })).toBe(
    false,
  );
  expect(onlyOffToolOverrides({ mcpServers: { a: true, b: false }, skills: { c: true } })).toEqual({
    mcpServers: { b: false },
  });
  expect(onlyOffToolOverrides({ mcpServers: { a: true } })).toBeUndefined();
});
