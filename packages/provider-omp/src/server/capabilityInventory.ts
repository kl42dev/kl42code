import type { ProviderCapabilityEntry } from "@t3tools/contracts";
import {
  capabilityName,
  configuredCapabilityEntries,
  readCapabilityMetadata,
} from "@t3tools/provider-core/server/capabilityInventory";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export const readOmpCapabilityInventory = Effect.fn("readOmpCapabilityInventory")(function* (
  cwd: string,
  launchArgs: string,
) {
  const path = yield* Path.Path;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const entries: ProviderCapabilityEntry[] = [];
  const args = tokenizeCliArgs(launchArgs).slice(0, 128);
  for (let i = 0; i < args.length && entries.length < 200; i++) {
    const arg = args[i]!;
    const directory =
      arg === "--plugin-dir"
        ? args[++i]
        : arg.startsWith("--plugin-dir=")
          ? arg.slice(13)
          : undefined;
    if (!directory) continue;
    const root = path.resolve(cwd, directory);
    const manifest = yield* readCapabilityMetadata(path.join(root, "plugin.json"));
    const name = typeof manifest?.name === "string" ? capabilityName(manifest.name) : undefined;
    if (name) entries.push({ name, state: "configured", scope: "environment" });
  }
  const mcp: ProviderCapabilityEntry[] = [];
  for (const file of [
    path.join(cwd, ".omp", "mcp.json"),
    path.join(cwd, ".omp", ".mcp.json"),
    path.join(cwd, "mcp.json"),
    path.join(cwd, ".mcp.json"),
  ]) {
    const metadata = yield* readCapabilityMetadata(file);
    mcp.push(...configuredCapabilityEntries(metadata?.mcpServers, "project"));
  }
  return {
    mcp: {
      coverage: "unsupported" as const,
      authority: "omp-config" as const,
      checkedAt,
      entries: mcp.slice(0, 200),
    },
    plugins: {
      coverage: "unsupported" as const,
      authority: "omp-config" as const,
      checkedAt,
      entries,
    },
  };
});

export const readOmpProjectedInventory = Effect.fn("readOmpProjectedInventory")(function* (
  roots: ReadonlyArray<string>,
  sessionId: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const plugins: ProviderCapabilityEntry[] = [];
  const mcp: ProviderCapabilityEntry[] = [];
  for (const root of roots.slice(0, 64)) {
    const manifest = yield* readCapabilityMetadata(`${root}/plugin.json`);
    const name = typeof manifest?.name === "string" ? capabilityName(manifest.name) : undefined;
    if (!name) continue;
    plugins.push({ name, state: "projected", scope: "session" });
    const connectors = yield* readCapabilityMetadata(`${root}/mcp.json`);
    mcp.push(
      ...configuredCapabilityEntries(connectors?.mcpServers, "session").flatMap((entry) => {
        const connectorName = capabilityName(`${name}:${entry.name}`);
        return connectorName
          ? [{ ...entry, name: connectorName, state: "projected" as const }]
          : [];
      }),
    );
  }
  return {
    mcp: {
      coverage: "unsupported" as const,
      authority: "omp-projection" as const,
      checkedAt,
      sessionId,
      entries: mcp.slice(0, 200),
    },
    plugins: {
      coverage: "unsupported" as const,
      authority: "omp-projection" as const,
      checkedAt,
      sessionId,
      entries: plugins.slice(0, 200),
    },
  };
});
