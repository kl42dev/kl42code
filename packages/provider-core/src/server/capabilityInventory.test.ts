import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { describe, expect } from "vite-plus/test";
import {
  configuredCapabilityEntries,
  configuredThreadToolFacts,
  codexThreadToolFacts,
  codexConfigInventory,
  readCapabilityMetadata,
  trustedThreadToolsMcp,
} from "./capabilityInventory.ts";

describe("redacted capability metadata", () => {
  it("keeps only bounded names and fixed state from untrusted config", () => {
    const entries = configuredCapabilityEntries(
      {
        safe: { command: "secret-command", env: { TOKEN: "secret" }, url: "https://secret" },
        disabled: { enabled: false },
        "https://host/?token=secret": {},
        "bad\nname": {},
        ["x".repeat(200)]: {},
      },
      "project",
    );
    expect(entries).toEqual([
      { name: "safe", state: "configured", scope: "project" },
      { name: "disabled", state: "configured", scope: "project", enabled: false },
    ]);
    expect(JSON.stringify(entries)).not.toContain("secret");
  });

  it("keeps exact trusted labels and uses ordinal rows for rejected names within the wire bounds", () => {
    const inventory = codexConfigInventory(
      {
        mcp_servers: {
          "Project:connector": {},
          "C:/work/tool": {},
          ...Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`server-${index}`, {}])),
        },
        plugins: { "plugin@marketplace": { enabled: true } },
      },
      "2026-11-20T00:00:00.000Z",
    );
    const facts = configuredThreadToolFacts(inventory);
    expect(facts.mcp.servers).toHaveLength(32);
    expect(facts.mcp.truncated).toBe(true);
    expect(facts.mcp.servers.slice(0, 2)).toEqual([
      { ordinal: 1, state: "configured", source: "unknown", name: "Project:connector" },
      { ordinal: 2, state: "configured", source: "unknown" },
    ]);
    expect(facts.extensions.plugins).toEqual([
      { ordinal: 1, state: "enabled", name: "plugin@marketplace" },
    ]);
    const rawFacts = codexThreadToolFacts(
      { mcp_servers: { "Workspace MCP": {}, "@scope/name": {}, "/private/path": {} } },
      "2026-11-20T00:00:00.000Z",
    );
    expect(rawFacts.mcp.servers).toEqual([
      { ordinal: 1, state: "configured", source: "unknown", name: "Workspace MCP" },
      { ordinal: 2, state: "configured", source: "unknown", name: "@scope/name" },
      { ordinal: 3, state: "configured", source: "unknown" },
    ]);
    expect(trustedThreadToolsMcp(undefined, "managed", 1_000)).toEqual({
      coverage: "unknown",
      servers: [],
    });
    expect(trustedThreadToolsMcp({}, "managed", 1_000)).toEqual({
      coverage: "configured",
      observedAt: 1_000,
      servers: [],
    });
    expect(
      trustedThreadToolsMcp(
        { "@scope/docs": {}, "Workspace MCP": {}, "/private/mcp": {} },
        "managed",
        1_000,
      ),
    ).toEqual({
      coverage: "configured",
      observedAt: 1_000,
      servers: [
        { ordinal: 1, state: "configured", source: "managed", name: "@scope/docs" },
        { ordinal: 2, state: "configured", source: "managed", name: "Workspace MCP" },
        { ordinal: 3, state: "configured", source: "managed" },
      ],
    });
    const truncatedMcp = trustedThreadToolsMcp(
      Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`server-${index}`, {}])),
      "managed",
      1_000,
    );
    expect(truncatedMcp.truncated).toBe(true);
    expect(truncatedMcp.servers).toHaveLength(32);
  });

  it("distinguishes authoritative empty config from absent or unsupported inventory", () => {
    expect(codexConfigInventory({}, "2026-11-20T00:00:00.000Z").mcp.coverage).toBe("complete");
    expect(codexConfigInventory({}, "2026-11-20T00:00:00.000Z").mcp.entries).toEqual([]);
    expect(codexConfigInventory({}, "2026-11-20T00:00:00.000Z").plugins.coverage).toBe("unknown");
  });
});

it.effect("bounds metadata reads and never follows file symlinks or returns private fields", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const file = `${root}/settings.json`;
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        name: "fixture",
        enabledPlugins: { safe: true },
        mcpServers: {
          connector: {
            url: "https://private.invalid",
            env: { TOKEN: "private-env" },
            headers: { Authorization: "private-header" },
          },
        },
        unrelated: "private-other",
      }),
    );
    const result = yield* readCapabilityMetadata(file);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(result?.name).toBe("fixture");
    expect(result?.enabledPlugins).toEqual({ safe: true });
    expect(result?.mcpServers).toEqual({ connector: {} });
    yield* fs.symlink(file, `${root}/link.json`);
    expect(yield* readCapabilityMetadata(`${root}/link.json`)).toBeUndefined();
    yield* fs.writeFileString(`${root}/huge.json`, "x".repeat(256 * 1024 + 1));
    expect(yield* readCapabilityMetadata(`${root}/huge.json`)).toBeUndefined();
    expect(yield* readCapabilityMetadata(`${root}/missing.json`)).toBeUndefined();
    yield* fs.writeFileString(file, "{ /* malformed */ }");
    expect(yield* readCapabilityMetadata(file)).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
