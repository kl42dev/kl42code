import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PreviewAutomationUnavailableError,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadReference,
  OrchestrationV2ThreadInheritance,
  RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { onlyOffToolOverrides } from "@t3tools/shared/agentTools";
import { formatThreadLink, hostedThreadLink } from "@t3tools/shared/threadLinks";

const ALL_MCP_CAPABILITIES = [
  "preview",
  "orchestration",
  "worktree",
  "device",
  "pull-requests",
  "issues",
  "background-wait",
] as const;
export type McpCapability = (typeof ALL_MCP_CAPABILITIES)[number];

export interface McpThreadCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  /** Admitted adapter driver recorded when the credential was issued. */
  readonly providerDriver?: ProviderDriverKind | undefined;
  /** A delegated child task; its parent owns the work it hands back. */
  readonly subagent?: boolean;
}

export interface McpClientCaller {
  readonly sessionId: string;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  /**
   * Another T3 Code environment's peer link. What it starts here carries its
   * session as `linkOrigin`, and it changes only that work (`linkOrigin.ts`).
   */
  readonly linked?: boolean | undefined;
  /** When a peer link's session ends unless it is used again, answered as `T3-Link-Expires-At`. */
  readonly linkExpiresAt?: DateTime.Utc | undefined;
  /**
   * Narrower modes the client asked for on this request (`T3-Mode-Limit`):
   * another environment passing on the limits of the agent it calls for.
   */
  readonly narrowedTo?: ClientModes | undefined;
  /** A linked environment's thread this request is made for (`T3-Sender-Thread`). */
  readonly senderThread?: OrchestrationV2LinkedSender | undefined;
  readonly inherited?: OrchestrationV2ThreadInheritance | undefined;
  /** An outside client's thread links go through this hosted app, as Copy thread's do. */
  readonly hostedAppUrl?: string | undefined;
}

/**
 * `T3-Mode-Limit: <runtimeMode>/<interactionMode>` lets an OAuth client cap
 * a request below what it was approved with: another environment passes on
 * the limits of the agent it calls for. It can only narrow (see
 * `clientModeCeiling`), so a client gains nothing by sending a broad one.
 */
export const MODE_LIMIT_HEADER = "t3-mode-limit";

const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);

export const parseModeLimit = (header: string) => {
  const [runtimeMode, interactionMode, ...rest] = header.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

/**
 * `T3-Link-Expires-At: <ISO time>` answers a peer link's request with when its
 * session now ends. Using a link renews it, so the linking side keeps this.
 */
export const LINK_EXPIRES_AT_HEADER = "t3-link-expires-at";

/**
 * `T3-Sender-Thread: <environmentId>/<threadId>/<title>`, each URI-encoded: the
 * thread another environment makes a request for, so what it sends here can name
 * it. Read only from a linked client.
 */
export const SENDER_THREAD_HEADER = "t3-sender-thread";
/** A linked sender's launch snapshot, encoded as base64url JSON. */
export const THREAD_INHERITANCE_HEADER = "t3-thread-inheritance";

const decodeInheritance = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadInheritance),
);
export function decodeThreadInheritance(linked: boolean | undefined, header: string | undefined) {
  if (!linked || !header) return;
  const bytes = Buffer.from(header, "base64url");
  if (bytes.toString("base64url") !== header) return;
  const decoded = Option.getOrUndefined(decodeInheritance(bytes.toString("utf8")));
  if (decoded?.toolOverrides === undefined) return decoded;
  // A server name from another environment may be a different server here, so it can only turn one off.
  const { toolOverrides, ...inherited } = decoded;
  const off = onlyOffToolOverrides(toolOverrides);
  return off === undefined ? inherited : { ...inherited, toolOverrides: off };
}

export interface ClientModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const runtimeModeRank: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};
const interactionModeRank: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

/**
 * The modes a client caller's writes are capped at: what it was approved
 * with, narrowed by what it asked for on this request. A read-only client
 * never reaches a write (`McpToolAccess` refuses it first), so it maps to the
 * lowest runtime mode rather than to nothing.
 */
export const clientModeCeiling = (client: McpClientCaller | undefined): ClientModes => {
  const approved: ClientModes = {
    runtimeMode:
      client === undefined || client.access === "read-only" ? "approval-required" : client.access,
    interactionMode: "default",
  };
  const asked = client?.narrowedTo;
  if (asked === undefined) return approved;
  return {
    runtimeMode:
      runtimeModeRank[asked.runtimeMode] < runtimeModeRank[approved.runtimeMode]
        ? asked.runtimeMode
        : approved.runtimeMode,
    interactionMode:
      interactionModeRank[asked.interactionMode] < interactionModeRank[approved.interactionMode]
        ? asked.interactionMode
        : approved.interactionMode,
  };
};

/**
 * A client approved above an administrator's runtime-mode ceiling acts as if it had narrowed
 * itself to the ceiling, so what it starts and schedules is not refused for a mode it never chose.
 */
export const withRuntimeModeCeiling = (
  scope: McpInvocationScope,
  ceiling: RuntimeMode | undefined,
): McpInvocationScope => {
  if (ceiling === undefined || scope.client === undefined) return scope;
  const asked = scope.client.narrowedTo;
  return {
    ...scope,
    client: {
      ...scope.client,
      narrowedTo: {
        runtimeMode:
          asked !== undefined && runtimeModeRank[asked.runtimeMode] < runtimeModeRank[ceiling]
            ? asked.runtimeMode
            : ceiling,
        interactionMode: asked?.interactionMode ?? "default",
      },
    },
  };
};

/** Thread callers default to their own thread; client callers need thread for tools that act as the caller. */
export interface McpInvocationScope {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller | undefined;
  readonly client: McpClientCaller | undefined;
  /** False while the Linked environments beta is off here; `/mcp` reads it per request. */
  readonly linkedEnvironments?: boolean;
  /**
   * The origin this `/mcp` request reached, e.g. a T3 Connect tunnel. Hosted clients cannot
   * see the URL they were configured with, so links they must fetch carry it. Unset in-process.
   */
  readonly origin?: string | undefined;
  /** False when the calling thread's project is on no forge T3 reads; `/mcp` reads it per request. */
  readonly forge?: boolean;
}

/** The thread whose agent is calling: one here, or a linked environment's calling through its link. */
export const callerThread = (
  scope: Pick<McpInvocationScope, "thread" | "client">,
): OrchestrationV2ThreadReference | undefined =>
  scope.thread === undefined ? scope.client?.senderThread : { threadId: scope.thread.threadId };

/**
 * T3 Code renders `t3-thread://` links as thread chips. Other MCP clients cannot open them, so
 * they get the hosted link Copy thread copies, which opens the thread in either app or a browser.
 * A known `title` labels the chip for clients that cannot load this environment's threads.
 */
export const threadLinkFor = (
  scope: Pick<McpInvocationScope, "environmentId" | "client">,
  threadId: ThreadId,
  title?: string,
): string => {
  const hostedAppUrl = scope.client?.hostedAppUrl;
  const ref = { environmentId: scope.environmentId, threadId };
  return hostedAppUrl === undefined
    ? formatThreadLink(ref, title)
    : hostedThreadLink(ref, hostedAppUrl);
};

export class McpInvocationContext extends Context.Service<
  McpInvocationContext,
  McpInvocationScope
>()("t3/mcp/McpInvocationContext") {}

type DiscoveryGate =
  | "outside_client"
  | "delegated_child"
  | "links_off"
  | "no_forge"
  | "missing_background_wait";

interface DiscoveryFacts {
  readonly thread: boolean;
  readonly delegated: boolean;
  readonly backgroundWait?: boolean | undefined;
  readonly links?: boolean | undefined;
  readonly forge?: boolean | undefined;
}

export function discoveryGateAllows(
  gate: DiscoveryGate,
  facts: DiscoveryFacts,
): boolean | undefined {
  switch (gate) {
    case "outside_client":
      return facts.thread;
    case "delegated_child":
      return !facts.delegated;
    case "missing_background_wait":
      return facts.thread ? facts.backgroundWait : false;
    case "links_off":
      return facts.links;
    case "no_forge":
      return facts.forge;
  }
}

// EnabledWhen receives only the MCP client profile; the current invocation supplies T3's facts.
function discoveryPredicate(gate: DiscoveryGate): () => boolean {
  return () => {
    const fiber = Fiber.getCurrent();
    const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
    return (
      scope === undefined ||
      discoveryGateAllows(gate, {
        thread: scope.thread !== undefined,
        delegated: scope.thread?.subagent === true,
        backgroundWait: scope.capabilities.has("background-wait"),
        links: scope.linkedEnvironments,
        forge: scope.forge,
      }) !== false
    );
  };
}

export const hiddenFromSubagents = discoveryPredicate("delegated_child");
export const hiddenFromOutsideClients = discoveryPredicate("outside_client");
export const hiddenWithoutBackgroundWait = discoveryPredicate("missing_background_wait");
export const hiddenWhileLinksOff = discoveryPredicate("links_off");
export const hiddenWithoutForge = discoveryPredicate("no_forge");

export type McpCapabilityError<C extends McpCapability> = C extends "preview"
  ? PreviewAutomationUnavailableError
  : McpCapabilityUnavailableError;

const missingCapability = (
  invocation: McpInvocationScope,
  capability: McpCapability,
): PreviewAutomationUnavailableError | McpCapabilityUnavailableError => {
  const fields = {
    environmentId: invocation.environmentId,
    ...(invocation.thread === undefined
      ? {}
      : {
          threadId: invocation.thread.threadId,
          providerSessionId: invocation.thread.providerSessionId,
          providerInstanceId: invocation.thread.providerInstanceId,
        }),
  };
  return capability === "preview"
    ? new PreviewAutomationUnavailableError({ capability, ...fields })
    : new McpCapabilityUnavailableError({ capability, ...fields });
};

export const requireMcpCapability = <const C extends McpCapability>(
  capability: C,
): Effect.Effect<McpInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation) => invocation.capabilities.has(capability),
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

export const requireThreadMcpCapability = <const C extends "preview" | "device">(
  capability: C,
): Effect.Effect<McpThreadInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation): invocation is McpThreadInvocationScope =>
        invocation.capabilities.has(capability) && invocation.thread !== undefined,
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

const threadCallerRequired = (operation: string) =>
  new OrchestratorMcpFailure({
    code: "thread_credential_required",
    message: `${operation} acts as the calling T3 thread, so it needs an agent running inside T3 Code. This MCP client signed in from outside a thread.`,
  });

export type McpThreadInvocationScope = McpInvocationScope & { readonly thread: McpThreadCaller };

export const requireThreadScope = (scope: McpInvocationScope, operation: string) =>
  scope.thread === undefined
    ? Effect.fail(threadCallerRequired(operation))
    : Effect.succeed(scope as McpThreadInvocationScope);
