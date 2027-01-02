import {
  AuthStandardClientScopes,
  type DeviceServiceState,
  type ProviderDriverKind,
  type ThreadId,
  ThreadToolsReadError,
  type ThreadToolsReadInput,
  ThreadToolsProviderName,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import type { ProviderThreadToolsFacts } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as McpCatalogEvidence from "../mcp/McpCatalogEvidence.ts";
import { describeMcpToolkits } from "../mcp/McpToolkitRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

type Session = EnvironmentAuth.AuthenticatedSession;
type Audience = Pick<Session, "scopes">;

export class ThreadToolsService extends Context.Service<
  ThreadToolsService,
  {
    readonly read: (
      input: ThreadToolsReadInput,
      audience: Audience,
    ) => Effect.Effect<ThreadToolsSnapshot, ThreadToolsReadError>;
  }
>()("t3/orchestration-v2/ThreadToolsService") {}

const MAX_BYTES = 32 * 1024;
const MAX_INCARNATIONS = 256;
const ownerDrivers = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "fx",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "omp",
  "muse",
  "omlx",
  "acpRegistry",
] as const;

type Owner = Extract<ThreadToolsSnapshot["provider"], { visibility: "owner" }>;
const asDriver = (driver: ProviderDriverKind | undefined): Owner["driver"] =>
  ownerDrivers.find((name) => name === driver) ?? "unknown";

const capability = (
  available: boolean | undefined,
): ThreadToolsSnapshot["attachment"]["issued"]["browser"] =>
  available === undefined ? "unknown" : available ? "granted" : "withheld";

const issuedCapabilities = (capabilities: ReadonlySet<string> | undefined) => ({
  browser: capability(capabilities?.has("preview")),
  devices: capability(capabilities?.has("device")),
  backgroundWait: capability(capabilities?.has("background-wait")),
});

function observedDeviceReadiness(
  state: DeviceServiceState,
): ThreadToolsSnapshot["deviceReadiness"] {
  if (state.hostStatus === "disabled") return "unavailable";
  let hasSetup = false;
  let allUnavailable = state.hosts.length > 0;
  // A very large or unobserved fleet cannot establish aggregate unavailability.
  for (const host of state.hosts.slice(0, 200)) {
    const status = state.hostStatuses[host.id]?.status;
    if (status === "ready" && host.agentDeviceInstalled) return "ready";
    if (status === "ready" || status === "installing") hasSetup = true;
    if (status !== "disabled" && status !== "failed") allUnavailable = false;
  }
  if (hasSetup) return "needs_setup";
  if (allUnavailable && state.hosts.length <= 200) return "unavailable";
  return "unknown";
}

const MAX_MCP_SERVER_ROWS = 32;
const isRowName = Schema.is(ThreadToolsProviderName);

/** One row per server T3 routes for the session: its name and state, never tools, URLs or headers. */
export function routedMcpServers(userMcp: {
  readonly names: ReadonlyArray<string>;
  readonly delivered: boolean;
}): Owner["mcp"] {
  return {
    coverage: "configured",
    servers: userMcp.names.slice(0, MAX_MCP_SERVER_ROWS).map((name, index) => ({
      ordinal: index + 1,
      ...(isRowName(name) ? { name } : {}),
      state: userMcp.delivered ? "configured" : "failed",
    })),
    ...(userMcp.names.length > MAX_MCP_SERVER_ROWS ? { truncated: true } : {}),
  };
}

function ownerProvider(
  driver: Owner["driver"],
  live: ProviderThreadToolsFacts | undefined,
  configured: ProviderThreadToolsFacts | undefined,
  activityCount: number | null,
  routed?: Owner["mcp"],
): Owner {
  const extensions = live?.extensions ??
    configured?.extensions ?? { coverage: "unknown", plugins: [] };
  return {
    visibility: "owner",
    driver,
    delivery: live?.delivery ?? "unknown",
    native: live?.native ?? { coverage: "unknown", knownNames: [] },
    mcp: (live?.mcp?.servers.length ? live.mcp : undefined) ??
      routed ??
      live?.mcp ??
      configured?.mcp ?? { coverage: "unknown", servers: [] },
    extensions:
      activityCount === null
        ? extensions
        : { ...extensions, activityLineCount: Math.min(32, activityCount) },
  };
}

function discardOptionalProviderFacts(snapshot: ThreadToolsSnapshot): ThreadToolsSnapshot {
  const provider = snapshot.provider;
  if (provider.visibility === "restricted") return snapshot;
  return {
    ...snapshot,
    provider: {
      visibility: "owner",
      driver: provider.driver,
      delivery: provider.delivery,
      native: {
        coverage: "unknown",
        knownNames: [],
        ...(provider.native.coverage === "unknown" ? {} : { truncated: true }),
      },
      mcp: {
        coverage: "unknown",
        servers: [],
        ...(provider.mcp.coverage === "unknown" ? {} : { truncated: true }),
      },
      extensions: {
        coverage: "unknown",
        plugins: [],
        ...(provider.extensions.coverage === "unknown" ? {} : { truncated: true }),
      },
    },
  };
}

const attachmentKey = (parts: ReadonlyArray<string | number | null>) => JSON.stringify(parts);

const fits = (snapshot: ThreadToolsSnapshot) =>
  Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= MAX_BYTES;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const catalogEvidence = yield* McpCatalogEvidence.McpCatalogEvidence;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const devices = yield* DeviceService.DeviceService;
  let generation = 0;
  const incarnations = new Map<ThreadId, { readonly key: string; readonly generation: number }>();

  function attachmentGeneration(threadId: ThreadId, key: string) {
    const previous = incarnations.get(threadId);
    incarnations.delete(threadId);
    const current = previous?.key === key ? previous : { key, generation: ++generation };
    incarnations.set(threadId, current);
    const oldest = incarnations.keys().next();
    if (incarnations.size > MAX_INCARNATIONS && !oldest.done) incarnations.delete(oldest.value);
    return current.generation;
  }

  const read = Effect.fn("ThreadToolsService.read")(
    function* ({ threadId }: ThreadToolsReadInput, audience: Audience) {
      const thread = yield* projections
        .findThreadToolsContext(threadId)
        .pipe(Effect.mapError(() => new ThreadToolsReadError({ threadId, reason: "unavailable" })));
      if (thread === null)
        return yield* new ThreadToolsReadError({ threadId, reason: "not_found" });
      const owner = AuthStandardClientScopes.every((scope) => audience.scopes.includes(scope));
      const [peeked, access, device] = yield* Effect.all([
        sessions.peekThreadToolsAttachment({
          providerSessionId: thread.providerSessionId,
          threadId,
          providerThreadId: thread.providerThreadId,
          instanceId: thread.instanceId,
          cwd: thread.cwd,
        }),
        serverSettings.peekAgentToolSettings(thread.projectPresent ? thread.projectId : null),
        devices.state,
      ]);
      const live = peeked?.pending === true ? undefined : peeked;
      const provider = yield* providers
        .peekThreadToolsProvider({
          threadId,
          instanceId: thread.instanceId,
          ...(owner && thread.cwd !== null ? { configuredCwd: thread.cwd } : {}),
        })
        .pipe(Effect.timeoutOption("100 millis"), Effect.map(Option.getOrUndefined));

      const sampledAt = yield* Clock.currentTimeMillis;
      const links = access?.linkedEnvironments;
      const forge = catalogEvidence.readForge(threadId, thread.projectId, sampledAt);
      const summary = thread.toolkitPolicySummary;
      const list = catalogEvidence.read({
        credentialId:
          live?.facts?.attachment === "unattached" ? undefined : live?.evidenceCredentialId,
        threadId,
        instanceId: thread.instanceId,
        delegated: thread.delegated,
        links,
        forge: forge?.available,
        policyRevision: summary?.revision ?? 0,
      });
      const state =
        peeked === undefined
          ? "unattached"
          : live === undefined
            ? "unknown"
            : list.catalog.provenance === "server_list"
              ? "attached"
              : (live.facts?.attachment ?? "unknown");
      const driver = asDriver(live?.driver ?? provider?.driver);
      const toolGroups = describeMcpToolkits({
        attachment: state,
        capabilities: live?.capabilities,
        delegated: thread.delegated,
        forge: forge?.available,
        links,
        plain: list.plain,
        deferred: list.deferred,
        deferredTools: list.deferredTools,
        serverListEvidence: list.evidence,
      });
      const snapshot: ThreadToolsSnapshot = {
        version: 1,
        threadId,
        sampledAt,
        attachmentGeneration: attachmentGeneration(
          threadId,
          attachmentKey([thread.instanceId, thread.providerThreadId, live?.incarnation ?? null]),
        ),
        policy: {
          revision: summary?.revision ?? 0,
          off: summary?.off ?? [],
          unknownOffCount: summary?.unknownOffCount ?? 0,
          restrictedWork: summary?.restrictedWork ?? "inactive",
          edit: "read_only",
        },
        attachment: {
          state,
          issued: issuedCapabilities(live?.capabilities),
          nextAttachment: {
            browser: capability(access?.browser),
            devices: capability(access?.devices),
            backgroundWait: capability(provider?.backgroundWait),
          },
        },
        forge:
          forge === undefined
            ? { state: "unknown" }
            : {
                state: forge.available ? "available" : "unavailable",
                observedAt: forge.observedAt,
              },
        deviceReadiness: observedDeviceReadiness(device),
        catalog: list.catalog,
        groups:
          summary === undefined
            ? toolGroups
            : toolGroups.map((group) => ({
                ...group,
                choice: summary.off.includes(group.id) ? "off" : "default",
              })),
        provider: owner
          ? ownerProvider(
              driver,
              live?.facts,
              provider?.configured,
              live?.facts !== undefined && (driver === "pi" || driver === "omp")
                ? thread.extensionActivityCount
                : null,
              live?.userMcp === undefined || live.userMcp.names.length === 0
                ? undefined
                : routedMcpServers(live.userMcp),
            )
          : { visibility: "restricted" },
        unknownDescriptorCount: 0,
      };
      if (fits(snapshot)) return snapshot;
      const bounded = discardOptionalProviderFacts(snapshot);
      if (fits(bounded)) return bounded;
      return yield* new ThreadToolsReadError({ threadId, reason: "unavailable" });
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: "500 millis",
          orElse: () => Effect.fail(new ThreadToolsReadError({ threadId, reason: "timeout" })),
        }),
      ),
  );
  return ThreadToolsService.of({ read });
});

export const layer = Layer.effect(ThreadToolsService, make);
