import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Infers the legacy preflight state directory from its SQLite path.
import * as NodePath from "node:path";

import packageJson from "../../package.json" with { type: "json" };
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { hostShellWord } from "../cli/invocation.ts";
import { BUILD_MIGRATION_HEAD, recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { skippedV2Migrations } from "../persistence/Migrations.ts";
import { reconciledV2PreviewHistory } from "../persistence/reconcileV2PreviewMigration.ts";
import type * as ProcessRunner from "../processRunner.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  inspectPinnedServiceExecutable,
  inspectServiceExecutable,
  readLauncherGuard,
  LAUNCHER_GUARD_ARGS,
  type ServiceArtifactCommand,
  readRuntimeCapabilities,
  runtimeCanReadSecretStore,
  readServicePreflightResult,
  RUNTIME_CAPABILITIES_ARGS,
  SERVICE_CAPABILITIES_TIMEOUT_MS,
  SERVICE_PREFLIGHT_TIMEOUT_MS,
  SERVICE_PROBE_MAX_BYTES,
  serviceExecutableMatches,
  servicePreflightArgs,
  type ServicePreflightResult,
} from "./serviceArtifactProbe.ts";
import {
  acquireLiveServiceLayout,
  findBlockingServiceUpdateFence,
  physicalServiceDatabaseDirectory,
  readServiceLayout,
  serviceHomePathBlocker,
  serviceLayoutMessage,
} from "./serviceLayoutAdmission.ts";
import {
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_PROTOCOL,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";
import { ServiceUpdateFenceReadError } from "./serviceUpdateFence.ts";
import {
  type ServiceLayoutProof,
  decidePendingServiceUpdate,
} from "./pendingServiceUpdateDecision.ts";

const layoutRefusal = (
  admission: Extract<ReturnType<typeof acquireLiveServiceLayout>, { ok: false }>,
  platform: NodeJS.Platform,
  baseDir: string,
) =>
  serviceLayoutMessage(
    admission.reason,
    "path" in admission ? admission.path : undefined,
    hostShellWord(platform, "launcherBaseDir" in admission ? admission.launcherBaseDir : baseDir),
  );

export function servicePreflightLayoutBlocker(
  stateDir: string,
  allowOwnedCleanup: boolean,
  baseDir?: string,
  sealedKeyId?: string,
) {
  const { status, reason, keyId } = classifySecretStoreLayout(stateDir, baseDir);
  if (status === "legacy") {
    return allowOwnedCleanup || readServiceLayout(stateDir) === "legacy"
      ? undefined
      : "layout_unproved";
  }
  if (status === "v2") {
    return sealedKeyId === undefined || keyId === sealedKeyId ? undefined : "layout-changed";
  }
  if (allowOwnedCleanup && (status === "legacy_cleanup" || status === "v2_cleanup"))
    return undefined;
  return reason ?? status;
}

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly stateDir?: string;
  readonly liveDatabasePath?: string;
  readonly platform: NodeJS.Platform;
  readonly launcherProtocol: number;
  readonly version?: string;
  readonly updateId?: string | undefined;
  readonly allowOwnedCleanup?: boolean;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol, platform } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    return {
      status: "blocked",
      version,
      // A stale `t3` earlier on PATH (an old npm/nvm global) makes `t3 service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but t3@${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh\`.`,
        `Check that \`t3 --version\` prints ${version} and that \`which -a t3\` lists no older t3 (such as an npm or nvm install) first, then run \`~/.local/bin/t3 service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `t3 service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
    };
  }

  const stateDir = input.stateDir ?? NodePath.dirname(input.databasePath);
  const baseDir = NodePath.dirname(stateDir);
  const home = hostShellWord(platform, baseDir);
  let store: ServiceLayoutProof | undefined =
    input.liveDatabasePath === undefined ? undefined : { layout: "unproved" };
  const blocked = (reason: string) =>
    ({
      status: "blocked",
      version,
      reason,
      ...(store === undefined ? {} : { store }),
    }) as const;
  const pathBlocker = serviceHomePathBlocker(baseDir, stateDir);
  if (pathBlocker !== undefined) return blocked(serviceLayoutMessage(pathBlocker, undefined, home));
  let physicalLiveDir = stateDir;
  try {
    const physicalDir = physicalServiceDatabaseDirectory(stateDir, input.databasePath);
    if (input.liveDatabasePath !== undefined)
      physicalLiveDir = physicalServiceDatabaseDirectory(stateDir, input.liveDatabasePath);
    const stateFence = findBlockingServiceUpdateFence(stateDir, input.updateId);
    const physicalFence =
      physicalDir === stateDir
        ? undefined
        : findBlockingServiceUpdateFence(physicalDir, input.updateId);
    const liveFence =
      physicalLiveDir === stateDir || physicalLiveDir === physicalDir
        ? undefined
        : findBlockingServiceUpdateFence(physicalLiveDir, input.updateId);
    const fence = stateFence ?? physicalFence ?? liveFence;
    if (fence !== undefined) {
      return blocked(
        serviceLayoutMessage(
          "service_update_pending",
          undefined,
          hostShellWord(platform, fence.launcherBaseDir),
        ),
      );
    }
  } catch (cause) {
    return blocked(
      cause instanceof ServiceUpdateFenceReadError
        ? cause.message
        : serviceLayoutMessage("database-target-unproved"),
    );
  }
  const checkLayout = (directory: string) =>
    servicePreflightLayoutBlocker(
      directory,
      input.allowOwnedCleanup === true && input.updateId === undefined,
    );
  if (store !== undefined) {
    const observed = classifySecretStoreLayout(stateDir);
    const physical =
      physicalLiveDir === stateDir ? observed : classifySecretStoreLayout(physicalLiveDir);
    const transition = observed.transitionPhase ?? physical.transitionPhase;
    if (transition !== undefined) {
      store = { layout: transition };
    } else if (
      observed.status === "v2" &&
      observed.keyId !== undefined &&
      (physical.status === "legacy" || physical.keyId === observed.keyId)
    ) {
      store = { layout: "stable-sealed", keyId: observed.keyId };
    }
    const gate = decidePendingServiceUpdate({
      phase: "layout",
      stopped: false,
      layout: store.layout,
    });
    if (gate.action === "park") return blocked(serviceLayoutMessage(gate.reason, undefined, home));
  } else if (input.updateId !== undefined) {
    const blocker = checkLayout(stateDir);
    if (blocker !== undefined) return blocked(serviceLayoutMessage(blocker, undefined, home));
  }

  const admission =
    input.updateId === undefined && store === undefined
      ? acquireLiveServiceLayout(stateDir, input.databasePath, undefined, checkLayout)
      : undefined;
  if (admission?.ok === false) {
    return blocked(layoutRefusal(admission, platform, baseDir));
  }
  let recorded: ReturnType<typeof recordedMigrations>;
  try {
    admission?.assertHeld();
    recorded = recordedMigrations(input.databasePath);
  } catch (cause) {
    return blocked(
      cause instanceof ServiceUpdateFenceReadError
        ? cause.message
        : serviceLayoutMessage("database-target-unproved"),
    );
  } finally {
    admission?.release();
  }
  if (recorded === null) {
    return blocked(`Could not read this database to confirm t3@${version} supports it.`);
  }
  const newer = recorded
    .filter(({ id }) => id > BUILD_MIGRATION_HEAD)
    .map(({ id, name }) => `${id}_${name}`);
  if (newer.length > 0) {
    return blocked(
      `This database has migrations that t3@${version} does not know: ${newer.join(", ")}. A newer build wrote them, and running t3@${version} on this database is not safe. Stay on the newer release, or wait for a release that includes these migrations.`,
    );
  }

  // Startup reconciles V2 preview ids before it checks the history, so check what it will see.
  const reconciled = reconciledV2PreviewHistory(recorded);
  const incompatible =
    reconciled === null ? ["an unexpected V2 preview history"] : skippedV2Migrations(reconciled);
  if (incompatible.length > 0) {
    return blocked(
      `This database has incompatible migration history: ${incompatible.join(", ")}. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
    );
  }

  return { status: "ready", version, launcherProtocol, ...(store === undefined ? {} : { store }) };
}

/** Asks the direct staged runtime about the live layout and the selected SQLite image. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly stateDir: string;
    readonly baseDir?: string;
    readonly launcherProtocol: SupportedLauncherProtocol;
    readonly legacyLauncherProtocol?: SupportedLauncherProtocol;
    readonly allowOwnedCleanup?: boolean;
    readonly sealedKeyId?: string;
  }) {
    const step = "running the staged service preflight";
    const platform = yield* HostProcess.Platform;
    const blocked = (reason: string) =>
      new PinnedRuntimePreflightBlockedError({ version: input.targetVersion, reason });
    let sealedKeyId = input.sealedKeyId;
    const checkLayout = (directory: string) =>
      servicePreflightLayoutBlocker(
        directory,
        input.allowOwnedCleanup === true,
        directory === input.stateDir ? input.baseDir : undefined,
        sealedKeyId,
      );
    const acquire = (use: "launcher" | typeof checkLayout) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          acquireLiveServiceLayout(input.stateDir, input.databasePath, undefined, use),
        ),
        (admission) =>
          Effect.sync(() => {
            if (admission.ok) admission.release();
          }),
      );
    const baseDir = input.baseDir ?? NodePath.dirname(input.stateDir);
    const initial = yield* acquire("launcher");
    if (!initial.ok) return yield* blocked(layoutRefusal(initial, platform, baseDir));
    if (input.sealedKeyId !== undefined && initial.version !== 2) {
      return yield* blocked(
        serviceLayoutMessage("layout-changed", undefined, hostShellWord(platform, baseDir)),
      );
    }
    const physical = yield* Effect.try({
      try: () => physicalServiceDatabaseDirectory(input.stateDir, input.databasePath),
      catch: () => blocked(serviceLayoutMessage("database-target-unproved")),
    });
    const proveSealed = initial.version === 2 && input.allowOwnedCleanup !== true;
    if (initial.version === 2) {
      const blocker = checkLayout(input.stateDir) ?? checkLayout(physical);
      if (blocker !== undefined) {
        return yield* blocked(
          serviceLayoutMessage(blocker, undefined, hostShellWord(platform, baseDir)),
        );
      }
      if (proveSealed) {
        sealedKeyId ??= classifySecretStoreLayout(input.stateDir, baseDir).keyId;
        if (sealedKeyId === undefined) {
          return yield* blocked(
            serviceLayoutMessage("layout-changed", undefined, hostShellWord(platform, baseDir)),
          );
        }
      }
    }

    const command = pinnedRuntimeCommand(input.runtime);
    const executable = yield* Effect.tryPromise({
      try: () => inspectPinnedServiceExecutable(input.runtime),
      catch: (cause) => new PinnedRuntimeInstallError({ step, cause }),
    });
    const run = (args: ReadonlyArray<string>, timeout: number) =>
      input.runner
        .run({
          command: command.command,
          args: [...command.args, ...args],
          maxOutputBytes: SERVICE_PROBE_MAX_BYTES,
          timeout,
        })
        .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));

    const capabilities = readRuntimeCapabilities(
      yield* run(RUNTIME_CAPABILITIES_ARGS, SERVICE_CAPABILITIES_TIMEOUT_MS),
    );
    if (!runtimeCanReadSecretStore(capabilities, initial.version)) {
      return yield* blocked(
        initial.version === 2
          ? "The target runtime could not prove it reads this T3 home's sealed secret store. Choose a runtime that supports the sealed format."
          : "The target runtime could not confirm it supports this T3 home's secret-store layout.",
      );
    }
    let guardVersion: number | undefined;
    if (capabilities.status === "ready") {
      const guard = yield* run(LAUNCHER_GUARD_ARGS, SERVICE_CAPABILITIES_TIMEOUT_MS);
      const witness = readLauncherGuard(guard);
      if (witness?.path !== executable.path || (initial.version === 2 && witness.version !== 2)) {
        return yield* blocked(
          "The target runtime did not answer the capability probe from its own executable.",
        );
      }
      guardVersion = witness.version;
    }
    const admission = initial.version === 2 && !proveSealed ? yield* acquire(checkLayout) : initial;
    if (!admission.ok) return yield* blocked(layoutRefusal(admission, platform, baseDir));
    if (admission.version !== initial.version) {
      return yield* blocked(
        serviceLayoutMessage("layout-changed", undefined, hostShellWord(platform, baseDir)),
      );
    }
    const launcherProtocol =
      capabilities.status === "missing"
        ? (input.legacyLauncherProtocol ?? input.launcherProtocol)
        : input.launcherProtocol;
    const result = yield* run(
      servicePreflightArgs({
        ...input,
        stateDir: initial.version === 2 ? input.stateDir : physical,
        launcherProtocol,
        supportsStateDir: capabilities.status === "ready",
        allowOwnedCleanup: input.allowOwnedCleanup === true && guardVersion === 2,
        ...(proveSealed ? { liveDatabasePath: input.databasePath } : {}),
      }),
      SERVICE_PREFLIGHT_TIMEOUT_MS,
    );
    if (result.code !== 0) {
      return yield* new PinnedRuntimeInstallError({
        step,
        ...(result.code === null ? {} : { exitCode: Number(result.code) }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const preflight = readServicePreflightResult(
      result,
      launcherProtocol,
      input.targetVersion,
      proveSealed,
    );
    if (
      preflight === undefined ||
      !(yield* Effect.promise(() => serviceExecutableMatches(input.runtime.entryPath, executable)))
    ) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    yield* Effect.try({
      try: admission.assertHeld,
      catch: (cause) =>
        cause instanceof ServiceUpdateFenceReadError
          ? blocked(cause.message)
          : new PinnedRuntimeInstallError({
              step: "verifying the live secret-store layout",
              cause,
            }),
    });
    if (preflight.status === "blocked") return yield* blocked(preflight.reason);
    if (
      proveSealed &&
      (preflight.store?.layout !== "stable-sealed" ||
        preflight.store.keyId !== sealedKeyId ||
        checkLayout(input.stateDir) !== undefined ||
        checkLayout(physical) !== undefined)
    ) {
      return yield* blocked(
        serviceLayoutMessage("layout-changed", undefined, hostShellWord(platform, baseDir)),
      );
    }
  },
  Effect.scoped,
);

/** Proves the program which answered, independently of any selected runtime. */
export const probeServiceLauncherCapabilities = Effect.fn("cloud.service_preflight.launcher_guard")(
  function* (runner: ProcessRunner.ProcessRunner["Service"], artifact: ServiceArtifactCommand) {
    const failed = () =>
      new PinnedRuntimeInstallError({
        step: "proving the service launcher's own executable",
        instructions:
          "The service launcher did not prove its own executable. Install a guard-capable launcher for this T3 home.",
      });
    const executable = yield* Effect.tryPromise({
      try: () => inspectServiceExecutable(artifact.entryPath),
      catch: failed,
    });
    const result = yield* runner
      .run({
        command: artifact.command,
        args: [...artifact.args, ...LAUNCHER_GUARD_ARGS],
        env: artifact.env,
        maxOutputBytes: SERVICE_PROBE_MAX_BYTES,
        timeout: SERVICE_CAPABILITIES_TIMEOUT_MS,
      })
      .pipe(Effect.mapError(failed));
    const guard = readLauncherGuard(result);
    if (
      guard?.path !== executable.path ||
      !(yield* Effect.promise(() => serviceExecutableMatches(artifact.entryPath, executable)))
    )
      return yield* failed();
    return { ...executable, secretStoreGuard: guard.version };
  },
);
