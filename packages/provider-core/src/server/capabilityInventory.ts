// @effect-diagnostics nodeBuiltinImport:off -- Bounded metadata reads use a retained file handle.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  ThreadToolsProviderName,
  type ThreadToolsSnapshot,
  type ProviderCapabilityEntry,
  type ProviderCapabilityInventory,
  type ProviderCapabilityObservation,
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

type OwnerTools = Extract<ThreadToolsSnapshot["provider"], { readonly visibility: "owner" }>;
const isThreadToolsName = Schema.is(ThreadToolsProviderName);
const MAX_TOOL_INVENTORY_ROWS = 32;

export function threadToolsName(value: string): { readonly name?: string } {
  return isThreadToolsName(value) ? { name: value } : {};
}

const observedTime = (value: string | null) => {
  const timestamp = value === null ? Number.NaN : Date.parse(value);
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? { observedAt: timestamp } : {};
};

export function configuredThreadToolFacts(
  inventory: ProviderCapabilityInventory,
): Pick<OwnerTools, "mcp" | "extensions"> {
  const { mcp, plugins } = inventory;
  return {
    mcp: {
      coverage: mcp.checkedAt === null ? "unknown" : "configured",
      ...observedTime(mcp.checkedAt),
      ...(mcp.entries.length > MAX_TOOL_INVENTORY_ROWS ? { truncated: true } : {}),
      servers: mcp.entries.slice(0, MAX_TOOL_INVENTORY_ROWS).map((entry, index) => ({
        ordinal: index + 1,
        state: "configured",
        source:
          entry.scope === "project"
            ? "project"
            : entry.scope === "environment" && mcp.authority === "claude-settings"
              ? "user"
              : entry.scope === "session"
                ? "managed"
                : "unknown",
        ...threadToolsName(entry.name),
      })),
    },
    extensions: {
      coverage: plugins.checkedAt === null ? "unknown" : "configured",
      ...observedTime(plugins.checkedAt),
      ...(plugins.entries.length > MAX_TOOL_INVENTORY_ROWS ? { truncated: true } : {}),
      plugins: plugins.entries.slice(0, MAX_TOOL_INVENTORY_ROWS).map((entry, index) => ({
        ordinal: index + 1,
        state:
          entry.enabled === false
            ? "disabled"
            : entry.enabled === true || entry.state === "loaded"
              ? "enabled"
              : "unknown",
        ...threadToolsName(entry.name),
      })),
    },
  };
}

function trustedRows<A>(
  value: unknown,
  toRow: (name: string, metadata: unknown, ordinal: number) => A,
): { readonly rows: ReadonlyArray<A>; readonly truncated?: boolean } {
  const record = metadataRecord(value);
  const rows: A[] = [];
  for (const name in record) {
    if (!Object.hasOwn(record, name)) continue;
    if (rows.length === MAX_TOOL_INVENTORY_ROWS) return { rows, truncated: true };
    rows.push(toRow(name, record[name], rows.length + 1));
  }
  return { rows };
}

export function trustedThreadToolsMcp(
  value: unknown,
  source: NonNullable<OwnerTools["mcp"]["servers"][number]["source"]>,
  observedAt?: number,
): OwnerTools["mcp"] {
  if (value === undefined || value !== metadataRecord(value)) {
    return { coverage: "unknown", servers: [] };
  }
  const mcp = trustedRows(value, (name, _entry, ordinal) => ({
    ordinal,
    state: "configured" as const,
    source,
    ...threadToolsName(name),
  }));
  return {
    coverage: "configured",
    ...(observedAt !== undefined && Number.isSafeInteger(observedAt) && observedAt >= 0
      ? { observedAt }
      : {}),
    ...(mcp.truncated === undefined ? {} : { truncated: mcp.truncated }),
    servers: mcp.rows,
  };
}

export function codexThreadToolFacts(
  config: unknown,
  checkedAt: string,
): Pick<OwnerTools, "mcp" | "extensions"> {
  const record = metadataRecord(config);
  const observation = observedTime(checkedAt);
  const validMcp =
    record.mcp_servers === undefined || record.mcp_servers === metadataRecord(record.mcp_servers);
  const validPlugins =
    record.plugins !== undefined && record.plugins === metadataRecord(record.plugins);
  const mcp = trustedRows(record.mcp_servers, (name, _value, ordinal) => ({
    ordinal,
    state: "configured" as const,
    source: "unknown" as const,
    ...threadToolsName(name),
  }));
  const plugins = trustedRows(record.plugins, (name, value, ordinal) => {
    const enabled = typeof value === "boolean" ? value : metadataRecord(value).enabled;
    return {
      ordinal,
      state:
        enabled === true
          ? ("enabled" as const)
          : enabled === false
            ? ("disabled" as const)
            : ("unknown" as const),
      ...threadToolsName(name),
    };
  });
  return {
    mcp: {
      coverage: validMcp ? "configured" : "unknown",
      ...observation,
      ...(mcp.truncated === undefined ? {} : { truncated: mcp.truncated }),
      servers: mcp.rows,
    },
    extensions: {
      coverage: validPlugins ? "configured" : "unknown",
      ...(validPlugins ? observation : {}),
      ...(plugins.truncated === undefined ? {} : { truncated: plugins.truncated }),
      plugins: plugins.rows,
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
