// @effect-diagnostics nodeBuiltinImport:off -- Bounded metadata reads use a retained file handle.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type {
  ProviderCapabilityEntry,
  ProviderCapabilityInventory,
  ProviderCapabilityObservation,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

class CapabilityMetadataReadError extends Schema.TaggedError<CapabilityMetadataReadError>()(
  "CapabilityMetadataReadError",
  { cause: Schema.Defect() },
) {}
const decodeMetadata = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const MAX_ENTRIES = 200;
const MAX_BYTES = 256 * 1024;

function metadataRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function capabilityName(value: string): string | undefined {
  return value.length <= 120 &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]*$/.test(value) &&
    !value.includes("://")
    ? value
    : undefined;
}

export function configuredCapabilityEntries(
  value: unknown,
  scope: ProviderCapabilityEntry["scope"],
): ProviderCapabilityEntry[] {
  return Object.entries(metadataRecord(value))
    .slice(0, MAX_ENTRIES)
    .flatMap(([key, item]) => {
      const name = capabilityName(key);
      if (!name) return [];
      const record = metadataRecord(item);
      const enabled =
        typeof item === "boolean"
          ? item
          : typeof record.enabled === "boolean"
            ? record.enabled
            : undefined;
      return [{ name, state: "configured", scope, ...(enabled === undefined ? {} : { enabled }) }];
    });
}

export function unknownCapabilityInventory(): ProviderCapabilityInventory {
  const unknown: ProviderCapabilityObservation = {
    coverage: "unknown",
    authority: "none",
    checkedAt: null,
    entries: [],
  };
  return { mcp: unknown, plugins: unknown };
}

export function codexConfigInventory(
  config: unknown,
  checkedAt: string,
): ProviderCapabilityInventory {
  const record = metadataRecord(config);
  const servers = record.mcp_servers;
  const complete =
    servers === undefined ||
    (servers !== null &&
      typeof servers === "object" &&
      !Array.isArray(servers) &&
      Object.keys(servers).length <= MAX_ENTRIES &&
      Object.keys(servers).every((name) => capabilityName(name) !== undefined));
  return {
    mcp: {
      coverage: complete ? "complete" : "partial",
      authority: "codex-config",
      checkedAt,
      entries: configuredCapabilityEntries(servers, "unknown"),
    },
    plugins: {
      coverage: record.plugins === undefined ? "unknown" : "partial",
      authority: "codex-config",
      checkedAt,
      entries: configuredCapabilityEntries(record.plugins, "unknown"),
    },
  };
}

export const readCapabilityMetadata = Effect.fn("readCapabilityMetadata")(function (file: string) {
  return Effect.tryPromise({
    try: async () => {
      if (NodeFS.constants.O_NOFOLLOW === undefined) return undefined;
      const handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
        const buffer = Buffer.alloc(MAX_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > MAX_BYTES) return undefined;
        const decoded = decodeMetadata(buffer.toString("utf8", 0, bytesRead));
        if (Option.isNone(decoded)) return undefined;
        const parsed = metadataRecord(decoded.value);
        const redactMap = (value: unknown) =>
          Object.fromEntries(
            configuredCapabilityEntries(value, "unknown").map((entry) => [
              entry.name,
              entry.enabled === undefined ? {} : { enabled: entry.enabled },
            ]),
          );
        return {
          name: typeof parsed.name === "string" ? capabilityName(parsed.name) : undefined,
          enabledPlugins: Object.fromEntries(
            Object.entries(metadataRecord(parsed.enabledPlugins))
              .slice(0, MAX_ENTRIES)
              .flatMap(([name, enabled]) =>
                capabilityName(name) && typeof enabled === "boolean" ? [[name, enabled]] : [],
              ),
          ),
          mcpServers: redactMap(parsed.mcpServers),
        };
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new CapabilityMetadataReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
});
