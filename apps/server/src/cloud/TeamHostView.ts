import {
  DEFAULT_SERVER_SETTINGS,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerAuthDescriptor,
  type ServerConfig,
  type ServerLifecycleStreamEvent,
  type ServerProviders,
  type ServerSettings,
  type Project,
} from "@t3tools/contracts";
import {
  TEAM_HOST_ACCESS_VERSION,
  TEAM_HOST_LINK_APPROVAL_VERSION,
  type TeamHostProfile,
} from "@t3tools/contracts/teamHostAccess";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

// Work history can carry capability URLs returned by server tools before the viewer connected.
export function redactTeamHostCapabilityUrls(wire: string): string {
  return wire
    .replace(/(\/api\/(?:assets|attachments\/upload)\/)[\w-]+(?:\.[\w-]+)?/gu, "$1redacted")
    .replace(/(\/api\/hooks\/[^/\s\\"?#]+\/)[\w-]+/gu, "$1redacted")
    .replace(/(\/guest#)[\w-]+(?:\.[\w-]+)?/gu, "$1redacted")
    .replace(/(\/pair#token=)[\w-]+/gu, "$1redacted")
    .replace(/([?&](?:wsTicket|dpop)=)[\w.-]+/gu, "$1redacted");
}

const decoder = new TextDecoder();

export function redactTeamHostHttpResponse(response: HttpServerResponse.HttpServerResponse) {
  const { body } = response;
  if (body._tag !== "Uint8Array" || !body.contentType.startsWith("application/json"))
    return response;
  const original = body.text ?? decoder.decode(body.body);
  const redacted = redactTeamHostCapabilityUrls(original);
  return redacted === original
    ? response
    : HttpServerResponse.setBody(response, HttpBody.text(redacted, body.contentType));
}

function teamHostDescriptor(
  environment: ExecutionEnvironmentDescriptor,
  profile: TeamHostProfile = "viewer",
): ExecutionEnvironmentDescriptor {
  return {
    ...environment,
    capabilities: {
      teamHostAccess: TEAM_HOST_ACCESS_VERSION,
      teamHostLinkApproval: TEAM_HOST_LINK_APPROVAL_VERSION,
      teamHostForegroundStop: 1,
      connectionProbe: true,
      repositoryIdentity: environment.capabilities.repositoryIdentity,
      shellThreadFamilies: true,
      ...(environment.capabilities.threadToolsReadVersion === undefined
        ? {}
        : { threadToolsReadVersion: environment.capabilities.threadToolsReadVersion }),
      shellOlderSettled: true,
      ...(environment.capabilities.threadTasksV1 === true ? { threadTasksV1: true } : {}),
      ...(profile === "trusted-operator" && environment.capabilities.threadTaskActionsV1 === true
        ? { threadTaskActionsV1: true }
        : {}),
      ...(profile === "trusted-operator" &&
      environment.capabilities.remoteComposerStopReadV1 === true
        ? { remoteComposerStopReadV1: true }
        : {}),
    },
  };
}

export function teamHostServerConfig(input: {
  readonly environment: ExecutionEnvironmentDescriptor;
  readonly auth: ServerAuthDescriptor;
  readonly serverTime: string;
  readonly profile?: TeamHostProfile;
  readonly operator?: {
    readonly settings: ServerSettings;
    readonly providers: ServerProviders;
  };
}): ServerConfig {
  const { environment, auth, operator, serverTime } = input;
  const profile: TeamHostProfile =
    input.profile ?? (operator !== undefined ? "trusted-operator" : "viewer");
  const settings = operator?.settings;
  return {
    environment: teamHostDescriptor(environment, profile),
    auth: { ...auth, bootstrapMethods: [], sessionMethods: ["dpop-access-token"] },
    cwd: "/",
    keybindingsConfigPath: "/",
    keybindings: [],
    issues: [],
    providers: operator === undefined ? [] : teamHostProviders(operator.providers),
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings:
      settings === undefined
        ? DEFAULT_SERVER_SETTINGS
        : {
            ...DEFAULT_SERVER_SETTINGS,
            defaultModelSelection: settings.defaultModelSelection,
            fallbackModelSelection: settings.fallbackModelSelection,
            defaultRuntimeMode: settings.defaultRuntimeMode,
          },
    shellResumeCompletionMarker: true,
    shellThreadFamilies: true,
    threadLinkMetadata: true,
    shellOlderSettled: true,
    threadResumeCompletionMarker: true,
    threadSnapshotPagination: true,
    threadFind: true,
    threadFindProgressive: true,
    serverTime,
  };
}

export function teamHostProviders(providers: ServerProviders): ServerProviders {
  return providers.map((provider) => ({
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName,
    accentColor: provider.accentColor,
    supportedRuntimeModes: provider.supportedRuntimeModes,
    showInteractionModeToggle: provider.showInteractionModeToggle,
    enabled: provider.enabled,
    installed: provider.installed,
    status: provider.status,
    checkedAt: provider.checkedAt,
    version: provider.version,
    auth: { status: provider.auth.status },
    models: provider.models,
    slashCommands: [],
    skills: [],
  }));
}

export function teamHostLifecycle(
  event: ServerLifecycleStreamEvent,
  profile: TeamHostProfile = "viewer",
): ServerLifecycleStreamEvent {
  switch (event.type) {
    case "welcome":
      return {
        ...event,
        payload: {
          ...event.payload,
          environment: teamHostDescriptor(event.payload.environment, profile),
          cwd: "/",
        },
      };
    case "ready":
      return {
        ...event,
        payload: {
          at: event.payload.at,
          environment: teamHostDescriptor(event.payload.environment, profile),
        },
      };
    case "legacyThreadMigration":
      return event;
  }
}

export function teamHostTurnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "secret_request" && item.type !== "link_request") return item;
  const { url: _url, ...shared } = item;
  return shared;
}

export function teamHostProjectedTurnItem(
  row: OrchestrationV2ProjectedTurnItem,
): OrchestrationV2ProjectedTurnItem {
  const item = teamHostTurnItem(row.item);
  return item === row.item ? row : { ...row, item };
}

export function teamHostThreadProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    turnItems: projection.turnItems.map(teamHostTurnItem),
    visibleTurnItems: projection.visibleTurnItems.map(teamHostProjectedTurnItem),
  };
}

function redactKey<K extends string, T extends { readonly [key in K]: string }>(
  value: T,
  key: K,
): T {
  const redacted = redactTeamHostCapabilityUrls(value[key]);
  return redacted === value[key] ? value : { ...value, [key]: redacted };
}

// Text deltas can split a URL across frames, where the frame redaction misses it, so the text a
// delta is cut from is redacted first.
export function teamHostThreadEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent {
  switch (event.type) {
    case "message.updated":
      return { ...event, payload: redactKey(event.payload, "text") };
    case "plan.updated":
      return event.payload.kind === "proposed_plan"
        ? { ...event, payload: redactKey(event.payload, "markdown") }
        : event;
    case "turn-item.updated": {
      const item = teamHostTurnItem(event.payload);
      switch (item.type) {
        case "assistant_message":
        case "reasoning":
          return { ...event, payload: redactKey(item, "text") };
        case "proposed_plan":
          return { ...event, payload: redactKey(item, "markdown") };
        default:
          return { ...event, payload: item };
      }
    }
    default:
      return event;
  }
}

export function teamHostProject<T extends Pick<Project, "scripts" | "faviconPath">>(project: T): T {
  return { ...project, scripts: [], faviconPath: null };
}

export function teamHostShellItem(
  item: OrchestrationV2ShellStreamItem,
): OrchestrationV2ShellStreamItem {
  if (item.kind === "project.updated") return { ...item, project: teamHostProject(item.project) };
  if (item.kind === "snapshot") {
    return {
      ...item,
      snapshot: { ...item.snapshot, projects: item.snapshot.projects.map(teamHostProject) },
    };
  }
  return item;
}
