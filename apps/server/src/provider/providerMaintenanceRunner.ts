import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeUtil from "node:util";

import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  invalidateLatestProviderVersion,
  makeTargetedProviderUpdateAction,
  resolveLatestProviderUpdateAction,
  resolveLatestProviderVersion,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  resolveWsOmpOwnerMaintenance,
  type WsOmpMaintenanceOperation,
  type WsOmpRuntimeStatus,
} from "@t3tools/provider-omp/server";
import * as ServerConfig from "../config.ts";
import * as OmpGatewaySignIn from "../gateway/OmpGatewaySignIn.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);
const isOmpGatewaySignInError = Schema.is(OmpGatewaySignIn.OmpGatewaySignInError);

// Native updaters (`claude update`) download a ~300 MB binary without printing
// progress, and killing one mid-download leaves a truncated binary that the
// next run treats as installed. Allow a slow connection to finish.
const UPDATE_TIMEOUT_MINUTES = 30;
const UPDATE_TIMEOUT_MS = UPDATE_TIMEOUT_MINUTES * 60_000;
const UPDATE_OUTPUT_MAX_BYTES = 10_000;
// Sample installer output because every progress update resends the provider list to all clients.
const UPDATE_PROGRESS_INTERVAL = Duration.seconds(1);
const UPDATE_PROGRESS_MAX_LENGTH = 200;
// An installer may write for minutes without a line ending; only its tail matters.
const UPDATE_PARTIAL_LINE_MAX_LENGTH = 4_096;

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export class WsOmpRuntimeMaintenanceError extends Schema.TaggedError<
  WsOmpRuntimeMaintenanceError,
  { readonly brand: unique symbol }
>()("WsOmpRuntimeMaintenanceError", {
  reason: Schema.Literals([
    "feature-disabled",
    "host-unsupported",
    "stale-revision",
    "busy",
    "drain-deferred",
    "drain-timeout",
    "drain-failed",
    "already-running",
    "deactivate-blocked",
    "rollback-unavailable",
    "command-failed",
  ]),
  detail: Schema.String,
  deactivateBlockedReason: Schema.optionalKey(
    Schema.Literals([
      "not-installed",
      "has-previous-receipt",
      "shared-with-omp-instance",
      "busy",
      "host-unsupported",
    ]),
  ),
  output: Schema.optionalKey(Schema.NullOr(Schema.String)),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface WsOmpRuntimeMaintenanceResult {
  readonly status: WsOmpRuntimeStatus;
  readonly output: string | null;
}

export interface ProviderMaintenanceRunnerShape {
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          readonly targetVersion?: string | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
  /**
   * Runs owner-level maintenance (`install` | `update` | `rollback` | `deactivate`) at the
   * shared WS OMP runtime root without requiring any ordinary OMP instance. Refused while Part B
   * is disabled (Addendum P2-1).
   */
  readonly maintainWsOmpRuntime: (input: {
    readonly operation: WsOmpMaintenanceOperation;
    readonly expectedReceiptIdentity: string;
    readonly expectedRevision?: number;
  }) => Effect.Effect<WsOmpRuntimeMaintenanceResult, WsOmpRuntimeMaintenanceError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("t3/provider/providerMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Schema.TaggedError<ProviderMaintenanceCommandError>()(
  "ProviderMaintenanceCommandError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
  readonly advisoryEnriched: boolean;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const OPENCODE_SERVER_RESTART_MESSAGE =
  "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.";

const needsOpenCodeServerRestart = (providers: ReadonlyArray<ServerProvider>) =>
  providers.some(
    (provider) =>
      provider.driver === ProviderDriverKind.make("opencode") &&
      provider.installedVersion != null &&
      provider.version != null &&
      provider.installedVersion !== provider.version,
  );

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        const env = input.env ? { env: input.env, extendEnv: true } : {};
        // Windows batch shims require shell dispatch through resolveSpawnCommand.
        const resolved = yield* resolveSpawnCommand(input.command, input.args, env);
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              shell: resolved.shell,
              // Nothing answers an update command, so one that reads stdin must see EOF, not wait.
              stdin: "ignore",
              ...env,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: `Failed to run update command ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

        const pendingProgress = yield* Ref.make<string | null>(null);
        const onProgress = input.onProgress;
        if (onProgress) {
          yield* Ref.getAndSet(pendingProgress, null).pipe(
            Effect.flatMap((line) => (line === null ? Effect.void : onProgress(line))),
            Effect.repeat(Schedule.spaced(UPDATE_PROGRESS_INTERVAL)),
            Effect.forkScoped,
          );
        }
        const trackProgress = <E>(stream: Stream.Stream<Uint8Array, E>) => {
          if (!onProgress) {
            return stream;
          }
          const decoder = new TextDecoder();
          let partialLine = "";
          return stream.pipe(
            Stream.tap((chunk) => {
              const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
              partialLine = split.partialLine;
              const line =
                toProgressLine(split.partialLine) ??
                split.lines.map(toProgressLine).findLast((value) => value !== null);
              return line ? Ref.set(pendingProgress, line) : Effect.void;
            }),
          );
        };

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: trackProgress(child.stdout),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: trackProgress(child.stderr),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Update command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          timedOut: false,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    return yield* collectCommandResult().pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(UPDATE_TIMEOUT_MS)),
      Effect.map((result) =>
        Option.match(result, {
          onSome: (value) => value,
          onNone: () =>
            ({
              stdout: "",
              stderr: "",
              exitCode: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
            }) satisfies ProviderMaintenanceCommandResult,
        }),
      ),
    );
  },
);

export function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-UPDATE_PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

export function toProgressLine(line: string): string | null {
  if (/\x1b(?:\[[0-9]*)?$/.test(line)) {
    return null;
  }
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  return text.length <= UPDATE_PROGRESS_MAX_LENGTH
    ? text
    : `${text.slice(0, UPDATE_PROGRESS_MAX_LENGTH - 1)}…`;
}

function describeCommand(command: ProviderMaintenanceCommandAction): string {
  if (command.binaryPathAfterUpdate || command.lockKey.startsWith("ws-omp:"))
    return command.command;
  const executable = command.executable.split(/[\\/]/).pop() || command.executable;
  return [executable, ...command.args].join(" ");
}

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

// Updaters report on stderr, but may follow their error with hints (`claude update`
// ends with "Try running claude doctor"), so prefer the last line naming an error.
function failureReason(result: ProviderMaintenanceCommandResult): string | null {
  const streams = [result.stderr, result.stdout].map((output) =>
    output
      .split(/\r\n|\r|\n/)
      .map(toProgressLine)
      .filter((line) => line !== null),
  );
  return (
    streams.map((lines) => lines.findLast((line) => /error|fail/i.test(line))).find(Boolean) ??
    streams.map((lines) => lines.at(-1)).find(Boolean) ??
    null
  );
}

function failureMessage(result: ProviderMaintenanceCommandResult): string {
  if (result.timedOut) {
    return `Update timed out after ${UPDATE_TIMEOUT_MINUTES} minutes.`;
  }
  const summary =
    result.exitCode !== null && result.exitCode !== 0
      ? `Update command exited with code ${result.exitCode}`
      : "Update command failed";
  const reason = failureReason(result);
  return reason ? `${summary}: ${reason}` : `${summary}.`;
}

function isOutdatedProvider(provider: ServerProvider | undefined): boolean {
  return provider?.versionAdvisory?.status === "behind_latest";
}

function isStillInstalled(provider: ServerProvider): boolean {
  return provider.installed;
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

/** @public */
export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const manifestService = yield* ModelManifest.ModelManifest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const ompGatewaySignInOption = yield* Effect.serviceOption(OmpGatewaySignIn.OmpGatewaySignIn);
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const isWsOmpRuntimeMaintenanceError = Schema.is(WsOmpRuntimeMaintenanceError);
  const runMaintenanceCommand = (
    update: Pick<ProviderMaintenanceCommandAction, "executable" | "args" | "env">,
    onProgress?: (line: string) => Effect.Effect<void>,
  ) =>
    runProviderMaintenanceCommandWithSpawner({
      spawner,
      command: update.executable,
      args: update.args,
      ...(onProgress ? { onProgress } : {}),
      ...(update.env ? { env: update.env } : {}),
    });

  const inspectOrdinaryOmpRootUsage = Effect.fn(
    "ProviderMaintenanceRunner.inspectOrdinaryOmpRootUsage",
  )(function* (lockKey: string, launcherPath: string) {
    const ompDriver = ProviderDriverKind.make("omp");
    const providers = yield* providerRegistry.getProviders;
    const ompProviders = providers.filter((candidate) => candidate.driver === ompDriver);
    const sharingInstanceIds: Array<ProviderInstanceId> = [];
    let sharedWithOmpInstance = false;

    const capabilitiesList = yield* Effect.forEach(
      ompProviders,
      (candidate) =>
        providerRegistry
          .getProviderMaintenanceCapabilitiesForInstance(candidate.instanceId, candidate.driver)
          .pipe(Effect.map((capabilities) => ({ candidate, capabilities }))),
      { concurrency: "unbounded" },
    );
    for (const { candidate, capabilities } of capabilitiesList) {
      if (capabilities.update?.lockKey === lockKey) {
        sharingInstanceIds.push(candidate.instanceId);
        if (capabilities.update.binaryPathAfterUpdate === undefined) {
          sharedWithOmpInstance = true;
        }
      }
    }

    const settingsServiceOption = yield* Effect.serviceOption(ServerSettingsService);
    if (Option.isSome(settingsServiceOption)) {
      const settings = yield* settingsServiceOption.value.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (settings !== null) {
        for (const instance of Object.values(settings.providerInstances)) {
          if (instance.driver !== ompDriver) continue;
          const instanceConfig = instance.config;
          const binaryPath =
            typeof instanceConfig === "object" &&
            instanceConfig !== null &&
            !Array.isArray(instanceConfig) &&
            "binaryPath" in instanceConfig &&
            typeof instanceConfig.binaryPath === "string"
              ? instanceConfig.binaryPath.trim()
              : "";
          if (binaryPath === launcherPath) {
            sharedWithOmpInstance = true;
          }
        }
      }
    }

    return { sharingInstanceIds, sharedWithOmpInstance };
  });
  // Instances with other homes or accounts can still run the binary this update replaces. The
  // lock key names the package manager location, so other drivers there keep their own package.
  const instancesSharingInstallation = Effect.fn(
    "ProviderMaintenanceRunner.instancesSharingInstallation",
  )(function* (instanceId: ProviderInstanceId, provider: ProviderDriverKind, lockKey: string) {
    const providers = yield* providerRegistry.getProviders;
    const shared = yield* Effect.forEach(
      providers.filter(
        (candidate) => candidate.instanceId !== instanceId && candidate.driver === provider,
      ),
      (candidate) =>
        providerRegistry
          .getProviderMaintenanceCapabilitiesForInstance(candidate.instanceId, candidate.driver)
          .pipe(
            Effect.map((capabilities) =>
              capabilities.update?.lockKey === lockKey ? [candidate.instanceId] : [],
            ),
          ),
      { concurrency: "unbounded" },
    );
    return [instanceId, ...shared.flat()];
  });
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "An update is already running for this provider.",
      }),
  });

  const verifyFromRefresh = (
    refresh: Effect.Effect<ReadonlyArray<ServerProvider>>,
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
    phase: "pre-update" | "post-update",
  ): Effect.Effect<VerifiedProviderRefresh> =>
    refresh.pipe(
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
            advisoryEnriched: true,
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              refreshedProvider,
              maintenanceCapabilities,
            ).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            ),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedProviders): VerifiedProviderRefresh => ({
            providers,
            verifiedProviders,
            advisoryEnriched: true,
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider version verification failed", {
              provider,
              phase,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
                advisoryEnriched: false,
              }),
            ),
          ),
        );
      }),
    );

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetVersion = typeof target === "string" ? undefined : target.targetVersion;
    const targetKey = `instance:${instanceId}`;
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const update = capabilities.update;
    if (!update) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "This provider does not support one-click updates.",
      });
    }

    const startedAtRef = yield* Ref.make<string | null>(null);
    const settled = yield* Ref.make(false);
    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action: "update",
        state,
        targetVersion,
      });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        // Uninterruptible, so a dropped request cannot leave settled set without the state.
        const finish = (state: ServerProviderUpdateState) =>
          Ref.set(settled, true).pipe(
            Effect.andThen(setUpdateState(state)),
            Effect.map((providers) => ({ providers })),
            Effect.uninterruptible,
          );

        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            const setRunningMessage = (message: string) =>
              setUpdateState(
                makeUpdateState({
                  status: "running",
                  startedAt,
                  finishedAt: null,
                  message,
                }),
              ).pipe(Effect.asVoid);
            yield* setRunningMessage("Checking for the latest version");

            const settingsBefore = yield* Effect.serviceOption(ServerSettingsService).pipe(
              Effect.flatMap((service) =>
                Option.isSome(service)
                  ? service.value.getSettings.pipe(Effect.asSome)
                  : Effect.succeedNone,
              ),
            );

            // Recheck ownership after acquiring the cached lock in case the executable changed.
            const fresh = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            if (!fresh.update || fresh.update.lockKey !== update.lockKey) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: "Provider installation changed. Refresh and try again.",
                }),
              );
            }

            const manifest = yield* manifestService.current;
            // Check compatibility against what an unpinned command would install now.
            const candidateVersion =
              targetVersion ??
              (yield* invalidateLatestProviderVersion(fresh).pipe(
                Effect.andThen(resolveLatestProviderVersion(fresh)),
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(
                  ProviderLatestVersions.ProviderLatestVersions,
                  latestVersions,
                ),
              ));
            const advisory = ModelManifest.providerCompatibility(
              manifest,
              provider,
              candidateVersion,
            );
            const command =
              targetVersion !== undefined
                ? makeTargetedProviderUpdateAction(fresh, targetVersion)
                : resolveLatestProviderUpdateAction(fresh, candidateVersion);
            const rejected =
              targetVersion !== undefined
                ? !command ||
                  advisory?.recommendedVersion !== targetVersion ||
                  advisory.status !== "supported"
                : advisory?.status === "broken" || advisory?.status === "unsupported";
            if (rejected || !command) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message:
                    targetVersion !== undefined
                      ? "This version is no longer recommended or this installer cannot install a specific version. Refresh provider settings."
                      : "The latest provider version is incompatible with this T3 Code release. Review provider settings.",
                }),
              );
            }

            if (targetVersion === undefined) {
              const prior = (yield* providerRegistry.getProviders).find(
                (candidate) => candidate.instanceId === instanceId,
              );
              const precheck = yield* verifyFromRefresh(
                providerRegistry.refreshInstance(instanceId),
                provider,
                fresh,
                instanceId,
                "pre-update",
              );
              const alreadyCurrent =
                precheck.advisoryEnriched &&
                prior !== undefined &&
                precheck.verifiedProviders.length > 0 &&
                precheck.verifiedProviders.every(
                  (verified) =>
                    verified.checkedAt !== prior.checkedAt &&
                    verified.installed &&
                    verified.status !== "error" &&
                    verified.versionAdvisory?.status === "current",
                );
              if (alreadyCurrent) {
                return yield* finish(
                  makeUpdateState({
                    status: "succeeded",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: needsOpenCodeServerRestart(precheck.verifiedProviders)
                      ? OPENCODE_SERVER_RESTART_MESSAGE
                      : "Already up to date.",
                  }),
                );
              }
            }

            const sharingInstances = yield* instancesSharingInstallation(
              instanceId,
              provider,
              update.lockKey,
            );
            yield* setRunningMessage("Waiting for running provider work to finish.");
            const install = Effect.gen(function* () {
              yield* setRunningMessage(`Running ${describeCommand(command)}`);
              const result = yield* runMaintenanceCommand(command, setRunningMessage);
              if (result.timedOut || result.exitCode !== 0) {
                return yield* Effect.fail({
                  _tag: "ProviderInstallProcessFailed" as const,
                  result,
                });
              }
              yield* setRunningMessage("Verifying the installed version");
              const binaryPathChange = command.binaryPathAfterUpdate;
              if (binaryPathChange) {
                const settingsServiceOption = yield* Effect.serviceOption(ServerSettingsService);
                if (Option.isNone(settingsServiceOption))
                  return yield* new ServerProviderUpdateError({
                    provider,
                    reason: "Provider settings service is unavailable.",
                  });
                const settingsService = settingsServiceOption.value;
                const current = yield* settingsService.getSettings;
                const instance = current.providerInstances[instanceId];
                const config = instance?.config ?? {};
                if (
                  Option.isNone(settingsBefore) ||
                  !Equal.equals(
                    current.providerInstances,
                    settingsBefore.value.providerInstances,
                  ) ||
                  instance?.driver !== provider ||
                  typeof config !== "object" ||
                  config === null ||
                  Array.isArray(config) ||
                  (("binaryPath" in config && typeof config.binaryPath === "string"
                    ? config.binaryPath.trim()
                    : "") || binaryPathChange.fallback) !== binaryPathChange.expected
                ) {
                  return yield* new ServerProviderUpdateError({
                    provider,
                    reason: "Provider settings changed during installation. Refresh and try again.",
                  });
                }
                yield* settingsService.updateSettings(
                  {
                    providerInstances: {
                      ...current.providerInstances,
                      [instanceId]: {
                        ...instance,
                        config: { ...config, binaryPath: binaryPathChange.installed },
                      },
                    },
                  },
                  (next) => Equal.equals(next.providerInstances, current.providerInstances),
                );
              }
              return result;
            });
            const guarded = command.withRuntimeChange
              ? command.withRuntimeChange(install)
              : install;
            const gateInstall = update.lockKey.startsWith("ws-omp:")
              ? installationGate.updateSharedRoot(
                  { rootKey: update.lockKey, instanceIds: sharingInstances },
                  guarded.pipe(
                    Effect.catchTags({
                      ProviderInstallProcessFailed: ({ result }) => Effect.succeed(result),
                    }),
                  ),
                )
              : installationGate.update(
                  sharingInstances,
                  guarded.pipe(
                    Effect.catchTags({
                      ProviderInstallProcessFailed: ({ result }) => Effect.succeed(result),
                    }),
                  ),
                );
            const result =
              update.lockKey.startsWith("ws-omp:") && Option.isSome(ompGatewaySignInOption)
                ? yield* ompGatewaySignInOption.value
                    .withRuntimeMaintenance({
                      operation: "update",
                      allowWhenDisabled: true,
                      sharedWithOmpInstance: true,
                      run: gateInstall,
                    })
                    .pipe(
                      Effect.map(({ value }) => value),
                      Effect.mapError((error) =>
                        isOmpGatewaySignInError(error)
                          ? new ServerProviderUpdateError({
                              provider,
                              reason: error.message,
                            })
                          : error,
                      ),
                    )
                : yield* gateInstall;
            const finishedAt = yield* nowIso;
            if (result.timedOut || result.exitCode !== 0) {
              yield* Effect.logWarning("Provider update command failed", {
                provider,
                command: describeCommand(command),
                exitCode: result.exitCode,
                timedOut: result.timedOut,
                output: commandOutput(result),
              });
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: failureMessage(result),
                  output: commandOutput(result),
                }),
              );
            }

            const verified = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            yield* invalidateLatestProviderVersion(verified).pipe(
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            );
            const { verifiedProviders } = yield* verifyFromRefresh(
              providerRegistry.refreshAfterUpdate(provider, instanceId),
              provider,
              verified,
              instanceId,
              "post-update",
            );
            // Cursor about probes can fail transiently; missing versions alone do not imply failure.
            const couldNotVerify =
              verifiedProviders.length === 0 ||
              verifiedProviders.some((verifiedProvider) => {
                const installedVersion =
                  verifiedProvider.installedVersion !== undefined
                    ? verifiedProvider.installedVersion
                    : verifiedProvider.version;
                return (
                  !isStillInstalled(verifiedProvider) ||
                  (verifiedProvider.status === "error" &&
                    (verifiedProvider.auth.status !== "unauthenticated" ||
                      !verifiedProvider.version)) ||
                  (targetVersion !== undefined &&
                    installedVersion?.replace(/^v/, "") !== targetVersion)
                );
              });
            const stillOutdated =
              targetVersion === undefined &&
              verifiedProviders.some((verifiedProvider) => isOutdatedProvider(verifiedProvider));
            return yield* finish(
              makeUpdateState({
                status: couldNotVerify || stillOutdated ? "unchanged" : "succeeded",
                startedAt,
                finishedAt,
                message: couldNotVerify
                  ? "Update command completed, but T3 Code could not verify the provider version."
                  : stillOutdated
                    ? "Update command completed, but T3 Code still detects an outdated provider version."
                    : needsOpenCodeServerRestart(verifiedProviders)
                      ? OPENCODE_SERVER_RESTART_MESSAGE
                      : "Provider updated.",
                output: commandOutput(result),
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message: failure instanceof Error ? failure.message : "Update command failed.",
                output: null,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    return yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey: update.lockKey,
        onQueued: setQueuedState,
        run: runProviderUpdate(),
      })
      .pipe(
        // A dropped request interrupts the update; a "running" state would spin until restart.
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            // A finished state stays, even if the request drops while it is being written.
            if (yield* Ref.get(settled)) return;
            yield* setUpdateState(
              makeUpdateState({
                status: "failed",
                startedAt: yield* Ref.get(startedAtRef),
                finishedAt: yield* nowIso,
                message: "Update stopped before it finished.",
              }),
            );
          }).pipe(Effect.ignore),
        ),
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );
  });

  const maintainWsOmpRuntime: ProviderMaintenanceRunnerShape["maintainWsOmpRuntime"] = Effect.fn(
    "ProviderMaintenanceRunner.maintainWsOmpRuntime",
  )(function* (input) {
    if (Option.isNone(ompGatewaySignInOption) || !ompGatewaySignInOption.value.isEnabled) {
      return yield* new WsOmpRuntimeMaintenanceError({
        reason: "feature-disabled",
        detail: "Claude subscription gateway runtime maintenance is not enabled on this server.",
      });
    }
    if (
      Option.isNone(serverConfigOption) ||
      Option.isNone(fileSystemOption) ||
      Option.isNone(pathOption)
    ) {
      return yield* new WsOmpRuntimeMaintenanceError({
        reason: "host-unsupported",
        detail: "Server runtime configuration is unavailable.",
      });
    }
    const ompGatewaySignIn = ompGatewaySignInOption.value;
    const config = serverConfigOption.value;

    const resolved = yield* resolveWsOmpOwnerMaintenance({
      baseDir: config.baseDir,
      env: process.env,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystemOption.value),
      Effect.provideService(Path.Path, pathOption.value),
    );
    if (!resolved.supported) {
      return yield* new WsOmpRuntimeMaintenanceError({
        reason: "host-unsupported",
        detail: resolved.manualCommand,
      });
    }

    const command = resolved.commandFor(input.operation, {
      expectedReceiptIdentity: input.expectedReceiptIdentity,
    });
    const mapOwnerError = (error: unknown): WsOmpRuntimeMaintenanceError => {
      if (isWsOmpRuntimeMaintenanceError(error)) {
        return error;
      }
      if (isOmpGatewaySignInError(error)) {
        switch (error.reason) {
          case "feature-disabled":
            return new WsOmpRuntimeMaintenanceError({
              reason: "feature-disabled",
              detail: error.message,
            });
          case "stale-revision":
            return new WsOmpRuntimeMaintenanceError({
              reason: "stale-revision",
              detail: error.message,
            });
          case "drain-deferred":
            return new WsOmpRuntimeMaintenanceError({
              reason: "drain-deferred",
              detail: error.message,
            });
          case "drain-timeout":
            return new WsOmpRuntimeMaintenanceError({
              reason: "drain-timeout",
              detail: error.message,
            });
          case "drain-failed":
            return new WsOmpRuntimeMaintenanceError({
              reason: "drain-failed",
              detail: error.message,
            });
          case "busy":
          case "runtime-changing":
            return new WsOmpRuntimeMaintenanceError({
              reason: "busy",
              detail: error.message,
            });
          default:
            return new WsOmpRuntimeMaintenanceError({
              reason: "command-failed",
              detail: error.message,
            });
        }
      }
      if (isServerProviderUpdateError(error)) {
        return new WsOmpRuntimeMaintenanceError({
          reason: "already-running",
          detail: error.reason,
        });
      }
      return new WsOmpRuntimeMaintenanceError({
        reason: "command-failed",
        detail: error instanceof Error ? error.message : "WS OMP runtime maintenance failed.",
      });
    };

    const lockedOutcome = yield* commandCoordinator
      .withCommandLock({
        targetKey: "ws-omp-owner",
        lockKey: resolved.lockKey,
        onQueued: Effect.void,
        run: Effect.gen(function* () {
          const usage = yield* inspectOrdinaryOmpRootUsage(resolved.lockKey, resolved.launcherPath);
          const preStatus = yield* ompGatewaySignIn.getRuntimeStatus({
            sharedWithOmpInstance: usage.sharedWithOmpInstance,
          });
          if (
            preStatus.receiptIdentity !== input.expectedReceiptIdentity ||
            (input.expectedRevision !== undefined && preStatus.revision !== input.expectedRevision)
          ) {
            return Result.fail(
              new WsOmpRuntimeMaintenanceError({
                reason: "stale-revision",
                detail: "WS OMP runtime state changed. Refresh and try again.",
              }),
            );
          }
          if (input.operation === "deactivate") {
            if (usage.sharedWithOmpInstance) {
              return Result.fail(
                new WsOmpRuntimeMaintenanceError({
                  reason: "deactivate-blocked",
                  deactivateBlockedReason: "shared-with-omp-instance",
                  detail:
                    "Cannot deactivate the shared WS OMP runtime while an OMP provider instance still uses it.",
                }),
              );
            }
            if (preStatus.deactivateBlockedReason === "has-previous-receipt") {
              return Result.fail(
                new WsOmpRuntimeMaintenanceError({
                  reason: "deactivate-blocked",
                  deactivateBlockedReason: "has-previous-receipt",
                  detail: "WS OMP has a previous receipt; use rollback instead of deactivate.",
                }),
              );
            }
            if (preStatus.deactivateBlockedReason === "not-installed") {
              return Result.fail(
                new WsOmpRuntimeMaintenanceError({
                  reason: "deactivate-blocked",
                  deactivateBlockedReason: "not-installed",
                  detail: "WS OMP runtime is not installed.",
                }),
              );
            }
          }
          if (input.operation === "rollback" && !preStatus.canRollback) {
            return Result.fail(
              new WsOmpRuntimeMaintenanceError({
                reason: "rollback-unavailable",
                detail: "No previous verified WS OMP receipt is available for rollback.",
              }),
            );
          }

          const maintained = yield* ompGatewaySignIn
            .withRuntimeMaintenance({
              operation: input.operation,
              expectedReceiptIdentity: input.expectedReceiptIdentity,
              ...(input.expectedRevision === undefined
                ? {}
                : { expectedRevision: input.expectedRevision }),
              sharedWithOmpInstance: usage.sharedWithOmpInstance,
              run: installationGate.updateSharedRoot(
                { rootKey: resolved.lockKey, instanceIds: usage.sharingInstanceIds },
                Effect.gen(function* () {
                  const cmdResult = yield* runMaintenanceCommand(command);
                  if (cmdResult.timedOut || cmdResult.exitCode !== 0) {
                    const output = commandOutput(cmdResult);
                    if (output !== null && /receipt changed/i.test(output)) {
                      return yield* new WsOmpRuntimeMaintenanceError({
                        reason: "stale-revision",
                        detail: "WS OMP runtime state changed. Refresh and try again.",
                        output,
                      });
                    }
                    return yield* new WsOmpRuntimeMaintenanceError({
                      reason: "command-failed",
                      detail: failureMessage(cmdResult),
                      output,
                    });
                  }
                  return cmdResult;
                }),
              ),
            })
            .pipe(Effect.result);

          if (Result.isFailure(maintained)) {
            return Result.fail(mapOwnerError(maintained.failure));
          }

          if (usage.sharingInstanceIds.length > 0) {
            const ompDriver = ProviderDriverKind.make("omp");
            yield* Effect.forEach(
              usage.sharingInstanceIds,
              (instanceId) =>
                providerRegistry.refreshAfterUpdate(ompDriver, instanceId).pipe(Effect.ignore),
              { discard: true, concurrency: "unbounded" },
            );
          }

          return Result.succeed({
            status: maintained.success.status,
            output: commandOutput(maintained.success.value),
          } satisfies WsOmpRuntimeMaintenanceResult);
        }),
      })
      .pipe(Effect.mapError(mapOwnerError));

    if (Result.isFailure(lockedOutcome)) {
      return yield* lockedOutcome.failure;
    }
    return lockedOutcome.success;
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
    maintainWsOmpRuntime,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());
