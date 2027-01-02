import type { McpServerTransport } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  dropsSavedSecrets,
  EMPTY_MCP_SERVER_DRAFT,
  isInsecureMcpUrl,
  mcpServerDraftOf,
  mcpServerDraftProblem,
  mcpServerDraftTransport,
  withNewVariable,
  type McpServerDraft,
} from "./mcpServerForm.ts";

const none = new Set<string>();
const http = (url: string, rest: Partial<McpServerDraft> = {}): McpServerDraft => ({
  ...EMPTY_MCP_SERVER_DRAFT,
  name: "docs",
  kind: "http",
  url,
  ...rest,
});
const variable = (name: string, value = "x", sensitive = true, id = 0) => ({
  id,
  name,
  value,
  sensitive,
});

describe("mcpServerDraftProblem", () => {
  it.each([
    [http("https://mcp.example.com", { name: "Docs" }), { field: "name", reason: "invalid" }],
    [http("https://mcp.example.com", { name: "t3-code" }), { field: "name", reason: "invalid" }],
    [http("https://mcp.example.com", { name: "used" }), { field: "name", reason: "taken" }],
    [
      { ...EMPTY_MCP_SERVER_DRAFT, name: "docs" },
      { field: "command", reason: "missing" },
    ],
    [http(""), { field: "url", reason: "missing" }],
    [http("mcp.example.com"), { field: "url", reason: "url-invalid" }],
    [http("https://me:pw@mcp.example.com"), { field: "url", reason: "url-credentials" }],
    [http("http://192.168.1.4:3000/mcp"), { field: "url", reason: "url-insecure" }],
    [http("http://localhost:3000/mcp"), undefined],
    [
      http("https://mcp.example.com", {
        variables: [variable("X-Key"), variable("x-key", "y", true, 1)],
      }),
      { field: "variable", id: 1, reason: "duplicate" },
    ],
    [
      http("https://mcp.example.com", { variables: [variable("Bad Name")] }),
      { field: "variable", id: 0, reason: "name" },
    ],
    [
      http("https://mcp.example.com", { variables: [variable("X-Key", "")] }),
      { field: "variable", id: 0, reason: "value" },
    ],
    [
      http("https://mcp.example.com", { variables: [variable("X-Key", "${DOCS_KEY}", false)] }),
      undefined,
    ],
  ])("%#: reports the first problem", (draft, problem) => {
    expect(mcpServerDraftProblem(draft, new Set(["used"]))).toEqual(problem);
  });

  it("warns about plain HTTP to a private address, not to this machine", () => {
    expect(isInsecureMcpUrl(http("http://10.0.0.5/mcp"))).toBe(true);
    expect(isInsecureMcpUrl(http("http://127.0.0.1:3000/mcp"))).toBe(false);
  });
});

describe("saved secrets", () => {
  const savedHttp: McpServerTransport = {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
  };
  const savedCommand: McpServerTransport = {
    type: "stdio",
    command: "npx",
    args: ["-y", "docs server", ""],
    env: [{ name: "KEY", value: "", sensitive: true, valueRedacted: true }],
  };

  it.each([
    ["its query", savedHttp, { url: "https://mcp.example.com/mcp?region=eu" }, true],
    ["its path", savedHttp, { url: "https://mcp.example.com/other" }, false],
    ["its host", savedHttp, { url: "https://evil.example.com/mcp" }, false],
    ["nothing", savedCommand, {}, true],
    ["its command", savedCommand, { command: "bunx" }, false],
    ["its arguments", savedCommand, { args: "-y\nother" }, false],
  ] as const)("changing %s keeps them only at the same destination", (_what, saved, edit, kept) => {
    const draft = { ...mcpServerDraftOf("docs", saved, false), ...edit };
    expect(dropsSavedSecrets(draft)).toBe(!kept);
    expect(mcpServerDraftProblem(draft, none)).toEqual(
      kept ? undefined : { field: "variable", id: 0, reason: "value" },
    );
  });

  it("sends an untouched server back as saved, and a typed value instead of the saved one", () => {
    const draft = mcpServerDraftOf("docs", savedCommand, true);
    expect(mcpServerDraftTransport(draft)).toEqual(savedCommand);
    const added = withNewVariable(draft);
    expect(added.variables.map(({ id }) => id)).toEqual([0, 1]);
    const typed = {
      ...draft,
      variables: draft.variables.map((entry) => ({ ...entry, value: "new" })),
    };
    expect(mcpServerDraftTransport(typed)).toMatchObject({
      env: [{ name: "KEY", value: "new", sensitive: true }],
    });
    expect(JSON.stringify(mcpServerDraftTransport(typed))).not.toContain("valueRedacted");
  });
});
