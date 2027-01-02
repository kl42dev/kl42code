import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { supportsPiDurableHost } from "@t3tools/provider-pi-durable/server";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveServerInstallation } from "../cli/invocation.ts";
import { readAgentActivityPublishingActive } from "../cloud/config.ts";
import { resolveServerSelfUpdateCapability } from "../cloud/selfUpdate.ts";
import { resolveServiceLauncherMode } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isSpeechPlatformSupported } from "../speech/platform.ts";
import { resolveServerEnvironmentLabel } from "./ServerEnvironmentLabel.ts";
import { detectServerEnvironmentMachineKind } from "./ServerEnvironmentMachine.ts";

export class ServerEnvironmentIdPersistenceError extends Schema.TaggedError<ServerEnvironmentIdPersistenceError>()(
  "ServerEnvironmentIdPersistenceError",
  {
    operation: Schema.Literals(["check", "read", "write", "initialize"]),
    environmentIdPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.operation === "initialize") {
      return `Server environment ID file is missing or empty after initialization at '${this.environmentIdPath}'.`;
    }
    return `Server environment ID ${this.operation} failed at '${this.environmentIdPath}'.`;
  }
}

export class ServerEnvironment extends Context.Service<
  ServerEnvironment,
  {
    readonly getEnvironmentId: Effect.Effect<EnvironmentId>;
    readonly getDescriptor: Effect.Effect<ExecutionEnvironmentDescriptor>;
    readonly threadTaskActionsGate?: ThreadTaskActionsGate["Service"];
  }
>()("t3/environment/ServerEnvironment") {}

export class ServerEnvironmentIdentity extends Context.Service<
  ServerEnvironmentIdentity,
  {
    readonly getEnvironmentId: Effect.Effect<EnvironmentId>;
  }
>()("t3/environment/ServerEnvironment/ServerEnvironmentIdentity") {}

/** @public Server-owned activation gate shared by descriptor capability advertisement and public Tasks RPC handlers. */
export class ThreadTaskActionsGate extends Context.Service<
  ThreadTaskActionsGate,
  {
    readonly enabled: Effect.Effect<boolean>;
    /** The exact issuer checks this value in the same synchronous callback as the offer. */
    readonly isEnabledSync: () => boolean;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/environment/ServerEnvironment/ThreadTaskActionsGate") {}

/** The app supplies one gate to the capability, read and write layers; tests can change its value. */
export const makeThreadTaskActionsGate = Effect.fn("ServerEnvironment.makeThreadTaskActionsGate")(
  function* (initial: boolean) {
    const enabled = yield* Ref.make(initial);
    const changes = yield* PubSub.sliding<void>(1);
    return {
      enabled: Ref.get(enabled),
      isEnabledSync: () => Ref.getUnsafe(enabled),
      changes: Stream.fromPubSub(changes),
      setEnabled: (value: boolean) =>
        Ref.getAndSet(enabled, value).pipe(
          Effect.flatMap((previous) =>
            previous !== value
              ? PubSub.publish(changes, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.uninterruptible,
        ),
    } satisfies ThreadTaskActionsGate["Service"] & {
      readonly setEnabled: (value: boolean) => Effect.Effect<void>;
    };
  },
);

export const layerThreadTaskActionsEnabled = Layer.effect(
  ThreadTaskActionsGate,
  makeThreadTaskActionsGate(true),
);

export class PeerComposerStopGate extends Context.Service<
  PeerComposerStopGate,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly isOpen?: () => boolean;
    readonly enter?: () => (() => void) | undefined;
    readonly close?: () => void;
    readonly drain?: Effect.Effect<void>;
  }
>()("t3/environment/ServerEnvironment/PeerComposerStopGate") {}

export const layerPeerComposerStopGate = Layer.effect(
  PeerComposerStopGate,
  Effect.gen(function* () {
    let open = yield* ServerConfig.remoteComposerStopEnabled.pipe(
      Effect.orElseSucceed(() => false),
    );
    let active = 0;
    const drained = yield* Deferred.make<void>();
    const signalIfDrained = () => {
      if (!open && active === 0) Deferred.doneUnsafe(drained, Effect.void);
    };
    return PeerComposerStopGate.of({
      enabled: Effect.sync(() => open),
      isOpen: () => open,
      enter: () => {
        if (!open) return undefined;
        active += 1;
        return () => {
          active -= 1;
          signalIfDrained();
        };
      },
      close: () => {
        open = false;
        signalIfDrained();
      },
      drain: Deferred.await(drained),
    });
  }),
);

function platformOs(platform: NodeJS.Platform): ExecutionEnvironmentDescriptor["platform"]["os"] {
  switch (platform) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return "unknown";
  }
}

function platformArch(
  architecture: NodeJS.Architecture,
): ExecutionEnvironmentDescriptor["platform"]["arch"] {
  switch (architecture) {
    case "arm64":
      return "arm64";
    case "x64":
      return "x64";
    default:
      return "other";
  }
}

const makeIdentity = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;

  const readPersistedEnvironmentId = Effect.gen(function* () {
    const exists = yield* fileSystem.exists(serverConfig.environmentIdPath).pipe(
      Effect.mapError(
        (cause) =>
          new ServerEnvironmentIdPersistenceError({
            operation: "check",
            environmentIdPath: serverConfig.environmentIdPath,
            cause,
          }),
      ),
    );
    if (!exists) {
      return null;
    }

    const raw = yield* fileSystem.readFileString(serverConfig.environmentIdPath).pipe(
      Effect.map((value) => value.trim()),
      Effect.mapError(
        (cause) =>
          new ServerEnvironmentIdPersistenceError({
            operation: "read",
            environmentIdPath: serverConfig.environmentIdPath,
            cause,
          }),
      ),
    );

    return raw.length > 0 ? raw : null;
  });

  const persistEnvironmentId = Effect.fn("ServerEnvironmentIdentity.persistEnvironmentId")(
    function* (value: string, mode: "create" | "recover") {
      const destinationPath =
        mode === "recover"
          ? `${serverConfig.environmentIdPath}.recovery`
          : serverConfig.environmentIdPath;
      const tempPath = yield* fileSystem.makeTempFileScoped({
        directory: serverConfig.stateDir,
        prefix: ".environment-id-",
      });
      yield* fileSystem.writeFileString(tempPath, `${value}\n`);
      // Publish the completed file without replacing an ID created by another process.
      yield* fileSystem.link(tempPath, destinationPath).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
      if (mode === "recover") {
        // Keep the recovery ID so delayed initializers also publish the same winner.
        yield* fileSystem.remove(tempPath);
        yield* fileSystem.copyFile(destinationPath, tempPath);
        yield* fileSystem.rename(tempPath, serverConfig.environmentIdPath);
      }
    },
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new ServerEnvironmentIdPersistenceError({
          operation: "write",
          environmentIdPath: serverConfig.environmentIdPath,
          cause,
        }),
    ),
  );

  const environmentIdRaw = yield* Effect.gen(function* () {
    const persisted = yield* readPersistedEnvironmentId;
    if (persisted) {
      return persisted;
    }

    const generated = yield* random.uuidV4();
    yield* persistEnvironmentId(generated, "create");
    let winner = yield* readPersistedEnvironmentId;
    if (winner === null) {
      yield* persistEnvironmentId(generated, "recover");
      winner = yield* readPersistedEnvironmentId;
    }
    if (winner === null) {
      return yield* new ServerEnvironmentIdPersistenceError({
        operation: "initialize",
        environmentIdPath: serverConfig.environmentIdPath,
      });
    }
    return winner;
  });

  const environmentId = EnvironmentId.make(environmentIdRaw);
  return ServerEnvironmentIdentity.of({
    getEnvironmentId: Effect.succeed(environmentId),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const identity = yield* ServerEnvironmentIdentity;
  const threadTaskActionsGateOpt = yield* Effect.serviceOption(ThreadTaskActionsGate);
  const readThreadTaskActionsEnabled = Option.match(threadTaskActionsGateOpt, {
    onNone: () => Effect.succeed(false),
    onSome: (gate) => gate.enabled,
  });
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const hostLibc = hostPlatform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const environmentId = yield* identity.getEnvironmentId;
  const cwdBaseName = path.basename(serverConfig.cwd).trim();
  const label = yield* resolveServerEnvironmentLabel({ cwdBaseName });
  const machine = yield* detectServerEnvironmentMachineKind();
  const launcher = yield* resolveServiceLauncherMode();
  const serverSelfUpdate = resolveServerSelfUpdateCapability({
    desktopManaged: serverConfig.mode === "desktop",
    launcherManaged: launcher.managed,
  });
  const serverInstallation = serverSelfUpdate === null ? yield* resolveServerInstallation : null;
  // The desktop reports whether it can install updates; requests travel over its control fd.
  const desktopAppUpdate =
    serverSelfUpdate === "desktop-managed" &&
    serverConfig.desktopAppUpdate === true &&
    serverConfig.desktopTelemetryControlFd !== undefined;

  const databaseMigration = databaseMigrationHead(serverConfig.dbPath);
  const descriptor: ExecutionEnvironmentDescriptor = {
    environmentId,
    label,
    platform: {
      os: platformOs(hostPlatform),
      arch: platformArch(hostArchitecture),
      ...(machine === null ? {} : { machine }),
    },
    serverVersion: packageJson.version,
    buildLabel: "WS · OMP support",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
    capabilities: {
      ...(serverConfig.devEnablePiDurable === true &&
      supportsPiDurableHost(hostPlatform, hostArchitecture)
        ? { piDurableDevelopment: true }
        : {}),
      repositoryIdentity: true,
      connectionProbe: true,
      attachmentUploads: true,
      accessTokenRenewal: true,
      questionAttachments: true,
      fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES },
      pullRequests: true,
      pullRequestChecks: true,
      issues: true,
      linkedThreadRefreshes: true,
      issueLinkedThreads: true,
      threadLaunchIssues: true,
      issueTrackerAccounts: true,
      defaultIssueTracker: true,
      sideChats: true,
      messageInteractionMode: true,
      composerDeliveryKeybinding: true,
      vcsBranchStatus: true,
      inlineMessageContext: true,
      requiredWorktreeBootstrap: true,
      threadSettlement: true,
      threadAutoSettlement: true,
      storageCleanup: true,
      storageCleanupRun: true,
      databaseStorage: true,
      otlpEndpointCheck: true,
      secretSourceCheck: true,
      projectWorktreeCleanup: true,
      settledWorktreeCleanup: true,
      worktreesDirectory: true,
      ...(hostPlatform === "darwin" ? { fastWorktreeCheckout: true } : {}),
      activePrompts: true,
      activePromptsManage: true,
      activePromptsCatalog: true,
      libraryActivePrompts: true,
      skillInventory: true,
      projectDriverPromptPins: true,
      threadInstructionsRead: true,
      threadContextFilesList: true,
      // Settings are saved, but provider sessions don't get these servers yet.
      mcpServers: false,
      threadAutoSettlementScope: true,
      threadRestartContinuation: true,
      projectSettingsOverrides: true,
      projectProviderInstanceOverrides: true,
      threadSnooze: true,
      threadForceStop: true,
      queuedRunEditHold: true,
      environmentThemes: true,
      usageLimitSources: true,
      providerWorkspaceSnapshotsOnDemand: true,
      modelGatewayPresets: true,
      modelCatalogRefresh: true,
      usagePriceOverrides: true,
      usageModelAliases: true,
      threadUsageTotals: true,
      threadContextPolicy: true,
      projectContextPolicy: true,
      threadContextRescue: 1,
      threadPinning: true,
      threadPinReorder: true,
      threadActiveReorder: true,
      threadAutoSettleOptOut: true,
      threadProjectFromScratch: true,
      threadTitleRegeneration: true,
      commandOutputStreaming: true,
      threadVisitedTracking: true,
      threadPullRequests: true,
      threadPullRequestWatch: true,
      pullRequestStackActions: true,
      threadPullRequestLinking: true,
      serverResolvedCommandContext: true,
      threadStop: true,
      ...(hostPlatform === "win32" ? {} : { localServerStop: true }),
      previewTunnelSetting: true,
      environmentIcon: true,
      projectCloneTracking: true,
      projectOrganization: true,
      ignoredFileListing: true,
      ignoredFileSearch: true,
      triage: true,
      oneTimeSchedules: true,
      freshContext: true,
      scheduledTaskThreadModes: true,
      npmReleaseLookup: true,
      voiceTranscription: isSpeechPlatformSupported(hostPlatform, hostArchitecture, hostLibc),
      cloudVoiceTranscription: true,
      ...(serverSelfUpdate === null ? {} : { serverSelfUpdate }),
      ...(serverInstallation === null ? {} : { serverInstallation }),
      ...(serverSelfUpdate === "boot-service" || desktopAppUpdate
        ? { serverSelfUpdateProgress: true }
        : {}),
      ...(serverSelfUpdate === "boot-service" ? { serverUpdateStaging: true } : {}),
      serverUpdateReadiness: true,
      ...(desktopAppUpdate ? { desktopAppUpdate: true, desktopAppChannelSwitch: true } : {}),
      serverBrowser: true,
      peerLinks: true,
      peerDeviceSharing: true,
      mcpModeLimitHeader: true,
      linkFence: true,
      linkThreadStream: true,
      threadTasksV1: true,
      threadLinksV1: true,
      peerThreadTasksRelayV1: true,
      linkThreadTasksReadV1: true,
      linkClientPairing: true,
      linkPairingForLink: true,
      mcpApprovalCodes: true,
      peerLinkPairingCodes: true,
      mcpHostedApproval: true,
      shellThreadFamilies: true,
      threadToolsReadVersion: 1,
      shellOlderSettled: true,
      offerChatSetting: true,
      sidebarSwitchModeKeybinding: true,
      libraryMcpAuthorV1: true,
    },
  };

  return ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(environmentId),
    ...(Option.isSome(threadTaskActionsGateOpt)
      ? { threadTaskActionsGate: threadTaskActionsGateOpt.value }
      : {}),
    // Publishing opt-in, relay links, and Tasks action activation can resolve per request.
    getDescriptor: Effect.all([
      readAgentActivityPublishingActive(secrets),
      readThreadTaskActionsEnabled,
    ]).pipe(
      Effect.map(([agentActivityPublishing, threadTaskActionsEnabled]) => ({
        ...descriptor,
        capabilities: {
          ...descriptor.capabilities,
          agentActivityPublishing,
          ...(threadTaskActionsEnabled ? { threadTaskActionsV1: true as const } : {}),
        },
      })),
    ),
  });
});

export const layerIdentity = Layer.effect(ServerEnvironmentIdentity, makeIdentity);

export const layer = Layer.effect(ServerEnvironment, make).pipe(
  Layer.provideMerge(layerIdentity),
  Layer.provide(ProcessRunner.layer),
);
