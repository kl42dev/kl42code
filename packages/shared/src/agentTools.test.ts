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
  agentSafeMcpServer,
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
      projectMcpServersPatch: {
        [projectId]: { own: { enabled: false }, linear: { enabled: true } },
      },
    });
    expect(project(switched)?.mcpServers).toEqual({
      own: { ...command("own"), enabled: false },
      linear: { enabled: true },
    });
    // Explicit projectMcpServersPatch preserves sibling overrides changed concurrently.
    expect(project(switched)).toMatchObject({
      futureSetting: { kept: true },
      defaultAutoPull: true,
    });
    // An older client sends null once every setting it knows is gone.
    const cleared = patch(switched, { projectSettingsOverrides: { [projectId]: null } });
    expect(project(cleared)?.mcpServers).toEqual(project(switched)?.mcpServers);
    const removed = patch(cleared, {
      projectMcpServersPatch: { [projectId]: { own: null, linear: null } },
    });
    expect(project(removed)).toBeUndefined();
  });

  it("changes one server's startup and keeps the others", () => {
    const eager = (settings: ServerSettings, eagerMcpServersPatch: Record<string, boolean>) =>
      applyServerSettingsPatch(settings, { eagerMcpServersPatch });
    const both = eager(eager(DEFAULT_SERVER_SETTINGS, { a: true }), { b: true });
    expect(both.eagerMcpServers).toEqual(["a", "b"]);
    const again = eager(both, { a: true, missing: false });
    expect(again.eagerMcpServers).toEqual(["a", "b"]);
    expect(eager(again, { a: false }).eagerMcpServers).toEqual(["b"]);
  });

  it("needs provider authority to define or remove a server and settings authority to switch one", () => {
    const scopes = requiredScopesForServerSettingsPatch;
    const project = (mcpServers: McpServerProjectOverridesPatch) => ({
      projectSettingsOverrides: { [projectId]: { mcpServers } },
    });
    const projectPatch = (mcpServers: McpServerProjectOverridesPatch) => ({
      projectMcpServersPatch: { [projectId]: mcpServers },
    });
    const both = [AuthSettingsWriteScope, AuthProvidersManageScope];
    for (const servers of [{ linear }, { linear: null }]) {
      expect(scopes({ mcpServers: servers })).toEqual(both);
      expect(scopes(project(servers))).toEqual(both);
      expect(scopes(projectPatch(servers))).toEqual(both);
    }
    expect(scopes({ mcpServers: { linear: { enabled: false } } })).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(scopes(project({ linear: { enabled: false } }))).toEqual([AuthSettingsWriteScope]);
    expect(scopes(projectPatch({ linear: { enabled: false } }))).toEqual([AuthSettingsWriteScope]);
    expect(scopes({ eagerMcpServers: ["linear"] })).toEqual(both);
    expect(scopes({ eagerMcpServers: [] })).toEqual(both);
    expect(scopes({ eagerMcpServersPatch: { linear: false } })).toEqual(both);
    expect(scopes(project({ linear: { enabled: true, eager: true } }))).toEqual(both);
    expect(scopes(projectPatch({ linear: { enabled: true, eager: true } }))).toEqual(both);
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

describe("what agents read of a server", () => {
  it("marks a stored secret and a credential saved as plain text differently", () => {
    const variables = [
      { name: "STORED_TOKEN", value: "s3cret", sensitive: true },
      { name: "UNSET_TOKEN", value: "", sensitive: true },
      { name: "API_KEY", value: "s3cret", sensitive: false },
      { name: "GITHUB_TOKEN", value: "${GITHUB_TOKEN}", sensitive: false },
      { name: "LOG_LEVEL", value: "debug", sensitive: false },
      { name: "DATABASE_URL", value: "postgres://app:s3cret@db/main", sensitive: false },
    ];
    const values = {
      STORED_TOKEN: { stored: true },
      UNSET_TOKEN: { stored: false },
      API_KEY: { plainTextCredential: true },
      GITHUB_TOKEN: "${GITHUB_TOKEN}",
      LOG_LEVEL: "debug",
      DATABASE_URL: "postgres://<redacted>@db/main",
    };
    expect(
      agentSafeMcpServer({ type: "stdio", command: "npx", args: ["-y"], env: variables }),
    ).toEqual({ command: "npx", args: ["-y"], env: values });
    expect(
      agentSafeMcpServer({ type: "http", url: "https://example.com", headers: variables }),
    ).toEqual({ url: "https://example.com", headers: values });
  });

  it.each([
    ["https://user:s3cret@example.com/mcp", "https://<redacted>@example.com/mcp"],
    ["https://s3cret@example.com/mcp", "https://<redacted>@example.com/mcp"],
    ["https://${USER}:${PASS}@example.com/mcp", "https://${USER}:${PASS}@example.com/mcp"],
    [
      "https://example.com/mcp?region=eu&api_key=s3cret&accessToken=s3cret#a",
      "https://example.com/mcp?region=eu&api_key=<redacted>&accessToken=<redacted>#a",
    ],
    [
      "https://example.com/?X-Amz-Signature=s3cret&sig=",
      "https://example.com/?X-Amz-Signature=<redacted>&sig=",
    ],
    ["https://${HOST}/mcp?token=${TOKEN}", "https://${HOST}/mcp?token=${TOKEN}"],
    ["https://${HOST}/mcp?token=${TOKEN:-s3cret}", "https://${HOST}/mcp?token=<redacted>"],
  ] as const)("hides credentials in the URL %s", (url, shown) => {
    expect(agentSafeMcpServer({ type: "http", url, headers: [] })).toEqual({
      url: shown,
      headers: {},
    });
  });

  it.each([
    [
      ["--token", "s3cret", "--port", "80"],
      ["--token", "<redacted>", "--port", "80"],
    ],
    [
      ["--api-key=s3cret", "--secret=${S}"],
      ["--api-key=<redacted>", "--secret=${S}"],
    ],
    [
      ["--password", "${PASS}", "--verbose"],
      ["--password", "${PASS}", "--verbose"],
    ],
    [
      ["--token", "--verbose"],
      ["--token", "--verbose"],
    ],
    [
      ["-e", "API_KEY=s3cret", "-e", "MODE=fast"],
      ["-e", "API_KEY=<redacted>", "-e", "MODE=fast"],
    ],
    [
      [
        "mcp-remote",
        "https://a.example/mcp?token=s3cret",
        "--header",
        "Authorization: Bearer s3cret",
      ],
      [
        "mcp-remote",
        "https://a.example/mcp?token=<redacted>",
        "--header",
        "Authorization: <redacted>",
      ],
    ],
    [
      ["--header", "Authorization: Bearer ${T}"],
      ["--header", "Authorization: Bearer ${T}"],
    ],
  ] as const)("hides credentials in the arguments %j", (args, shown) => {
    expect(agentSafeMcpServer({ type: "stdio", command: "npx", args, env: [] })).toMatchObject({
      args: shown,
    });
  });

  it.each([
    ["sh", ["-lc", "exec mcp-server --api-key s3cret"], ["-lc", "<redacted>"]],
    ["/bin/bash", ["-c", "API_KEY=s3cret exec mcp-server"], ["-c", "<redacted>"]],
    [
      "env",
      ["API_KEY=s3cret", "sh", "-lc", "exec mcp-server --token s3cret"],
      ["API_KEY=<redacted>", "sh", "-lc", "<redacted>"],
    ],
    ["cmd.exe", ["/c", "mcp-server --api-key s3cret"], ["/c", "<redacted>"]],
    [
      "pwsh",
      ["-Command", "mcp-server", "--token", "s3cret"],
      ["-Command", "<redacted>", "<redacted>", "<redacted>"],
    ],
    ["env", ['-Ssh -lc "exec mcp-server --api-key s3cret"'], ["<redacted>"]],
    ["env", ['--split-string=sh -lc "exec mcp-server --api-key s3cret"'], ["<redacted>"]],
    ["env", ['-iSsh -lc "exec mcp-server --api-key s3cret"'], ["<redacted>"]],
    [
      "env",
      ["-uHOME", "sh", "-lc", "exec mcp-server --api-key s3cret"],
      ["-uHOME", "sh", "-lc", "<redacted>"],
    ],
    ["sh", ["-cexec mcp-server --api-key s3cret"], ["<redacted>"]],
    ["cmd.exe", ["/cmcp-server --api-key s3cret"], ["<redacted>"]],
    ["env", ["-Ssh -c", "exec mcp-server --api-key s3cret"], ["<redacted>", "<redacted>"]],
    [
      "env",
      ["-S", "sh -c", "exec mcp-server --api-key s3cret"],
      ["-S", "<redacted>", "<redacted>"],
    ],
    [
      "env",
      ["--split-string=sh -c", "exec mcp-server --api-key s3cret"],
      ["<redacted>", "<redacted>"],
    ],
    ["sh", ["launcher.sh", "-config=fixture"], ["launcher.sh", "-config=fixture"]],
    [
      "sh",
      ["-o", "errexit", "launcher.sh", "-config=fixture"],
      ["-o", "errexit", "launcher.sh", "-config=fixture"],
    ],
    [
      "sh",
      ["-o", "errexit", "-c", "exec mcp-server --api-key s3cret"],
      ["-o", "errexit", "-c", "<redacted>"],
    ],
    [
      "sh",
      ["-co", "errexit", "exec mcp-server --api-key s3cret"],
      ["-co", "errexit", "<redacted>"],
    ],
    ["cmd.exe", ["launcher.bat", "/config=fixture"], ["launcher.bat", "/config=fixture"]],
    [
      "pwsh",
      ["-File", "launcher.ps1", "-Command:status"],
      ["-File", "launcher.ps1", "-Command:status"],
    ],
    [
      "pwsh",
      ["-ExecutionPolicy", "Bypass", "-Command", "mcp-server --api-key s3cret"],
      ["-ExecutionPolicy", "Bypass", "-Command", "<redacted>"],
    ],
    [
      "bash",
      ["-O", "extglob", "-c", "exec mcp-server --api-key s3cret"],
      ["-O", "extglob", "-c", "<redacted>"],
    ],
    [
      "bash",
      ["+O", "extglob", "-c", "exec mcp-server --api-key s3cret"],
      ["+O", "extglob", "-c", "<redacted>"],
    ],
    [
      "bash",
      ["-c", "-O", "extglob", "exec mcp-server --api-key s3cret"],
      ["-c", "-O", "extglob", "<redacted>"],
    ],
    [
      "bash",
      ["-cO", "extglob", "exec mcp-server --api-key s3cret"],
      ["-cO", "extglob", "<redacted>"],
    ],
    [
      "bash",
      ["-Oc", "extglob", "exec mcp-server --api-key s3cret"],
      ["-Oc", "extglob", "<redacted>"],
    ],
    [
      "sh",
      ["-oc", "errexit", "exec mcp-server --api-key s3cret"],
      ["-oc", "errexit", "<redacted>"],
    ],
    [
      "zsh",
      ["-oSHWORDSPLIT", "-c", "exec mcp-server --api-key s3cret"],
      ["-oSHWORDSPLIT", "-c", "<redacted>"],
    ],
    [
      "bash",
      ["-O", "extglob", "launcher.sh", "-config=fixture"],
      ["-O", "extglob", "launcher.sh", "-config=fixture"],
    ],
  ] as const)("redacts inline shell command strings for %s %j", (command, args, shown) => {
    expect(agentSafeMcpServer({ type: "stdio", command, args, env: [] })).toMatchObject({
      command,
      args: shown,
    });
  });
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
