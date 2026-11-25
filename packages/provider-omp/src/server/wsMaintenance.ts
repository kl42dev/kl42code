// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 receipt verification hashes installed binaries incrementally with node:crypto.
import * as NodeCrypto from "node:crypto";

import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenance";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OMP_GATEWAY_PROTOCOL, type WsOmpRuntimeStatus } from "./gatewayProtocol.ts";
import { supportsOmpFormBridge } from "./mcpInjection.ts";
import { WS_OMP_RUNTIME_SOURCE } from "./wsOmpRuntimeSource.ts";

const WS_OMP_VERSION_RE = /^\d+\.\d+\.\d+-ws\.[1-9]\d*\.[1-9]\d*$/;
const WS_OMP_TAG_RE = /^\d+\.\d+\.\d+-nightly\.\d{8}\.ws-\d{6}\.[1-9]\d*$/;
const WS_OMP_SHA_RE = /^[0-9a-f]{64}$/;
const WS_OMP_COMMIT_RE = /^[0-9a-f]{40}$/;
const WS_OMP_MANUAL_COMMAND = "Install Python 3.12+ and authenticated GitHub CLI, then refresh.";

export type WsOmpMaintenanceOperation = "install" | "update" | "rollback" | "deactivate";

export interface WsOmpActivationReceipt {
  readonly version: string;
  readonly releaseTag: string;
  readonly ompCommit: string;
  readonly t3Commit: string;
  readonly sha256: string;
  readonly binarySha256: string;
}

export interface WsOmpRuntimePaths {
  readonly root: string;
  readonly channelMajor: "18" | "19";
  readonly launcherPath: string;
  readonly lockKey: string;
}

export type WsOmpRuntimeInspection =
  | {
      readonly kind: "missing";
      readonly root: string;
      readonly channelMajor: "18" | "19";
      readonly launcherPath: string;
      readonly launcherPresent: boolean;
      readonly receiptIdentity: string;
      readonly active: null;
      readonly previous: null;
      readonly canRollback: false;
    }
  | {
      readonly kind: "invalid";
      readonly root: string;
      readonly channelMajor: "18" | "19";
      readonly launcherPath: string;
      readonly launcherPresent: boolean;
      readonly receiptIdentity: string;
      readonly active: null;
      readonly previous: WsOmpActivationReceipt | null;
      readonly canRollback: boolean;
      readonly reason: "receipt-invalid";
    }
  | {
      readonly kind: "incompatible";
      readonly root: string;
      readonly channelMajor: "18" | "19";
      readonly launcherPath: string;
      readonly launcherPresent: boolean;
      readonly receiptIdentity: string;
      readonly binaryPath: string;
      readonly active: WsOmpActivationReceipt;
      readonly previous: WsOmpActivationReceipt | null;
      readonly canRollback: boolean;
    }
  | {
      readonly kind: "ready";
      readonly root: string;
      readonly channelMajor: "18" | "19";
      readonly launcherPath: string;
      readonly launcherPresent: boolean;
      readonly receiptIdentity: string;
      readonly binaryPath: string;
      readonly active: WsOmpActivationReceipt;
      readonly previous: WsOmpActivationReceipt | null;
      readonly canRollback: boolean;
    };

export interface WsOmpOwnerMaintenanceCommand {
  readonly operation: WsOmpMaintenanceOperation;
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
  readonly env: NodeJS.ProcessEnv;
  readonly root: string;
  readonly launcherPath: string;
}

export type WsOmpOwnerMaintenanceResolution =
  | {
      readonly supported: false;
      readonly root: string;
      readonly channelMajor: "18" | "19";
      readonly launcherPath: string;
      readonly lockKey: string;
      readonly manualCommand: string;
    }
  | {
      readonly supported: true;
      readonly root: string;
      readonly channelMajor: "18" | "19";
      readonly launcherPath: string;
      readonly lockKey: string;
      readonly executable: string;
      readonly commandFor: (
        operation: WsOmpMaintenanceOperation,
        options?: { readonly expectedReceiptIdentity?: string },
      ) => WsOmpOwnerMaintenanceCommand;
    };

export function compareWsOmpVersions(current: string, latest: string): number {
  if (!current.includes("-ws.") && latest.includes("-ws.")) return -1;
  return compareSemverVersions(current, latest);
}

export function wsOmpRuntimePaths(path: Path.Path, baseDir: string): WsOmpRuntimePaths {
  const root = path.join(baseDir, "runtime", "ws-omp");
  const channelMajor: "18" | "19" = supportsOmpFormBridge ? "19" : "18";
  const launcherPath = path.join(root, supportsOmpFormBridge ? "omp-bridge" : "omp");
  return {
    root,
    channelMajor,
    launcherPath,
    lockKey: "ws-omp:" + root,
  };
}

function receiptMajor(receipt: WsOmpActivationReceipt): number {
  return Number.parseInt(receipt.version.split(".", 1)[0] ?? "", 10);
}

function parseActivationReceipt(value: unknown): WsOmpActivationReceipt | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const version = record.version;
  const releaseTag = record.releaseTag;
  const ompCommit = record.ompCommit;
  const t3Commit = record.t3Commit;
  const sha256 = record.sha256;
  const binarySha256 = record.binarySha256;
  if (
    typeof version !== "string" ||
    typeof releaseTag !== "string" ||
    typeof ompCommit !== "string" ||
    typeof t3Commit !== "string" ||
    typeof sha256 !== "string" ||
    typeof binarySha256 !== "string"
  ) {
    return null;
  }
  if (
    !WS_OMP_VERSION_RE.test(version) ||
    !WS_OMP_TAG_RE.test(releaseTag) ||
    !WS_OMP_COMMIT_RE.test(ompCommit) ||
    !WS_OMP_COMMIT_RE.test(t3Commit) ||
    !WS_OMP_SHA_RE.test(sha256) ||
    !WS_OMP_SHA_RE.test(binarySha256)
  ) {
    return null;
  }
  const major = Number.parseInt(version.split(".", 1)[0] ?? "", 10);
  if (major !== 18 && major !== 19) {
    return null;
  }
  return { version, releaseTag, ompCommit, t3Commit, sha256, binarySha256 };
}

function receiptsEqual(a: WsOmpActivationReceipt, b: WsOmpActivationReceipt): boolean {
  return (
    a.version === b.version &&
    a.releaseTag === b.releaseTag &&
    a.ompCommit === b.ompCommit &&
    a.t3Commit === b.t3Commit &&
    a.sha256 === b.sha256 &&
    a.binarySha256 === b.binarySha256
  );
}

const decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

const readJsonFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return { status: "missing" as const };
  const text = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
  if (text === null) return { status: "invalid" as const };
  const decoded = decodeJsonUnknown(text);
  return Result.isSuccess(decoded)
    ? { status: "ok" as const, value: decoded.success }
    : { status: "invalid" as const };
});

const hashFileSha256 = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "File") {
    return null;
  }
  const hash = NodeCrypto.createHash("sha256");
  const ok = yield* fs.stream(filePath).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        hash.update(chunk);
      }),
    ),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  return ok ? hash.digest("hex") : null;
});

function canonicalizeReceipt(receipt: WsOmpActivationReceipt | null) {
  if (receipt === null) return null;
  return {
    binarySha256: receipt.binarySha256,
    ompCommit: receipt.ompCommit,
    releaseTag: receipt.releaseTag,
    sha256: receipt.sha256,
    t3Commit: receipt.t3Commit,
    version: receipt.version,
  };
}

/**
 * Computes a deterministic, restart-safe SHA-256 identity of the on-disk WS OMP receipt state and
 * launcher presence matching Python's `receipt_identity(root, channel_major)` byte-for-byte.
 */
export function computeWsOmpReceiptIdentity(input: {
  readonly channelMajor: "18" | "19";
  readonly launcherPresent: boolean;
  readonly active: WsOmpActivationReceipt | null;
  readonly previous: WsOmpActivationReceipt | null;
  readonly corruptDigest?: string | null;
}): string {
  const payload =
    input.corruptDigest !== undefined && input.corruptDigest !== null
      ? {
          channelMajor: input.channelMajor,
          corruptDigest: input.corruptDigest,
          launcherPresent: input.launcherPresent,
        }
      : {
          active: canonicalizeReceipt(input.active),
          channelMajor: input.channelMajor,
          launcherPresent: input.launcherPresent,
          previous: canonicalizeReceipt(input.previous),
        };
  return NodeCrypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

const hashCorruptReceiptFiles = Effect.fnUntraced(function* (
  root: string,
  channelMajor: "18" | "19",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  const names =
    channelMajor === "19"
      ? (["active-bridge.json"] as const)
      : (["active.json", "previous.json"] as const);
  for (const name of names) {
    hash.update(Buffer.from(`${name}\0`, "utf8"));
    const bytes = yield* fs.readFile(path.join(root, name)).pipe(Effect.orElseSucceed(() => null));
    if (bytes !== null) {
      hash.update(bytes);
    }
    hash.update(Buffer.from("\0", "utf8"));
  }
  return hash.digest("hex");
});

const verifyInstalledReceipt = Effect.fnUntraced(function* (
  root: string,
  expected: WsOmpActivationReceipt,
) {
  const path = yield* Path.Path;
  const versionDir = path.join(root, "versions", expected.version);
  const installedReceiptRaw = yield* readJsonFile(path.join(versionDir, "receipt.json"));
  if (installedReceiptRaw.status !== "ok") {
    return null;
  }
  const installedReceipt = parseActivationReceipt(installedReceiptRaw.value);
  if (installedReceipt === null || !receiptsEqual(installedReceipt, expected)) {
    return null;
  }
  const binaryPath = path.join(versionDir, "dist", "omp");
  const digest = yield* hashFileSha256(binaryPath);
  if (digest !== expected.binarySha256) {
    return null;
  }
  return binaryPath;
});

/**
 * Authoritatively inspects the shared WS OMP runtime root, verifying activation receipts,
 * version-directory receipts, and executable SHA-256 digests before admitting any managed child.
 *
 * Before C1a publishes a provenance-pinned managed artifact, `verifyManagedReceipt` defaults to
 * returning `false` so pre-C1a binaries keep private managed profiles sealed.
 */
export const inspectWsOmpRuntimeRoot = Effect.fn("inspectWsOmpRuntimeRoot")(function* (input: {
  readonly baseDir: string;
  readonly verifyManagedReceipt?: (receipt: WsOmpActivationReceipt) => boolean;
}): Effect.fn.Return<WsOmpRuntimeInspection, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = wsOmpRuntimePaths(path, input.baseDir);
  const verifyManaged = input.verifyManagedReceipt ?? (() => false);
  const launcherPresent = yield* fs
    .exists(paths.launcherPath)
    .pipe(Effect.orElseSucceed(() => false));

  let active: WsOmpActivationReceipt | null = null;
  let previous: WsOmpActivationReceipt | null = null;

  const makeCorruptInvalid = Effect.fnUntraced(function* (
    prev: WsOmpActivationReceipt | null,
    canRollback: boolean,
  ): Effect.fn.Return<WsOmpRuntimeInspection, never, FileSystem.FileSystem | Path.Path> {
    const corruptDigest = yield* hashCorruptReceiptFiles(paths.root, paths.channelMajor);
    return {
      kind: "invalid",
      root: paths.root,
      channelMajor: paths.channelMajor,
      launcherPath: paths.launcherPath,
      launcherPresent,
      receiptIdentity: computeWsOmpReceiptIdentity({
        channelMajor: paths.channelMajor,
        launcherPresent,
        active: null,
        previous: null,
        corruptDigest,
      }),
      active: null,
      previous: prev,
      canRollback,
      reason: "receipt-invalid",
    };
  });

  if (paths.channelMajor === "19") {
    const raw = yield* readJsonFile(path.join(paths.root, "active-bridge.json"));
    if (raw.status === "missing") {
      return {
        kind: "missing",
        root: paths.root,
        channelMajor: paths.channelMajor,
        launcherPath: paths.launcherPath,
        launcherPresent,
        receiptIdentity: computeWsOmpReceiptIdentity({
          channelMajor: paths.channelMajor,
          launcherPresent,
          active: null,
          previous: null,
        }),
        active: null,
        previous: null,
        canRollback: false,
      };
    }
    if (
      raw.status !== "ok" ||
      typeof raw.value !== "object" ||
      raw.value === null ||
      Array.isArray(raw.value)
    ) {
      return yield* makeCorruptInvalid(null, false);
    }
    const state = raw.value as Record<string, unknown>;
    active = parseActivationReceipt(state.active);
    if (state.previous !== null && state.previous !== undefined) {
      previous = parseActivationReceipt(state.previous);
      if (previous === null) {
        return yield* makeCorruptInvalid(null, false);
      }
    }
    if (active === null) {
      const canRollback =
        previous !== null && (yield* verifyInstalledReceipt(paths.root, previous)) !== null;
      return yield* makeCorruptInvalid(previous, canRollback);
    }
  } else {
    const activeRaw = yield* readJsonFile(path.join(paths.root, "active.json"));
    const previousRaw = yield* readJsonFile(path.join(paths.root, "previous.json"));
    if (activeRaw.status === "missing") {
      return {
        kind: "missing",
        root: paths.root,
        channelMajor: paths.channelMajor,
        launcherPath: paths.launcherPath,
        launcherPresent,
        receiptIdentity: computeWsOmpReceiptIdentity({
          channelMajor: paths.channelMajor,
          launcherPresent,
          active: null,
          previous: null,
        }),
        active: null,
        previous: null,
        canRollback: false,
      };
    }
    if (previousRaw.status === "ok") {
      previous = parseActivationReceipt(previousRaw.value);
      if (previous !== null && receiptMajor(previous) !== 18) {
        previous = null;
      }
    }
    if (activeRaw.status !== "ok") {
      const canRollback =
        previous !== null && (yield* verifyInstalledReceipt(paths.root, previous)) !== null;
      return yield* makeCorruptInvalid(previous, canRollback);
    }
    active = parseActivationReceipt(activeRaw.value);
    if (active === null || receiptMajor(active) !== 18) {
      const canRollback =
        previous !== null && (yield* verifyInstalledReceipt(paths.root, previous)) !== null;
      return yield* makeCorruptInvalid(previous, canRollback);
    }
  }

  const receiptIdentity = computeWsOmpReceiptIdentity({
    channelMajor: paths.channelMajor,
    launcherPresent,
    active,
    previous,
  });
  const canRollback =
    previous !== null && (yield* verifyInstalledReceipt(paths.root, previous)) !== null;
  const binaryPath = yield* verifyInstalledReceipt(paths.root, active);
  if (binaryPath === null) {
    return {
      kind: "invalid",
      root: paths.root,
      channelMajor: paths.channelMajor,
      launcherPath: paths.launcherPath,
      launcherPresent,
      receiptIdentity,
      active: null,
      previous,
      canRollback,
      reason: "receipt-invalid",
    };
  }

  if (!verifyManaged(active)) {
    return {
      kind: "incompatible",
      root: paths.root,
      channelMajor: paths.channelMajor,
      launcherPath: paths.launcherPath,
      launcherPresent,
      receiptIdentity,
      binaryPath,
      active,
      previous,
      canRollback,
    };
  }

  return {
    kind: "ready",
    root: paths.root,
    channelMajor: paths.channelMajor,
    launcherPath: paths.launcherPath,
    launcherPresent,
    receiptIdentity,
    binaryPath,
    active,
    previous,
    canRollback,
  };
});

export function deriveWsOmpRuntimeStatus(input: {
  readonly inspection: WsOmpRuntimeInspection;
  readonly revision: number;
  readonly hostSupported: boolean;
  readonly changing: boolean;
  readonly busy: boolean;
  readonly sharedWithOmpInstance: boolean;
}): WsOmpRuntimeStatus {
  const { inspection, revision, hostSupported, changing, busy, sharedWithOmpInstance } = input;
  const deactivationIncomplete = inspection.kind === "missing" && inspection.launcherPresent;
  const phase: WsOmpRuntimeStatus["phase"] = !hostSupported
    ? "host-unsupported"
    : changing
      ? "changing"
      : inspection.kind === "missing"
        ? "missing"
        : inspection.kind === "ready"
          ? "ready"
          : "incompatible";

  const deactivateBlockedReason: WsOmpRuntimeStatus["deactivateBlockedReason"] = !hostSupported
    ? "host-unsupported"
    : busy || changing
      ? "busy"
      : inspection.active === null && !inspection.launcherPresent
        ? "not-installed"
        : inspection.previous !== null
          ? "has-previous-receipt"
          : sharedWithOmpInstance
            ? "shared-with-omp-instance"
            : null;

  const reason: WsOmpRuntimeStatus["reason"] = !hostSupported
    ? "host-unsupported"
    : changing
      ? "changing"
      : busy
        ? "busy"
        : deactivationIncomplete
          ? "deactivation-incomplete"
          : inspection.kind === "missing"
            ? "missing"
            : inspection.kind === "invalid"
              ? "receipt-invalid"
              : inspection.kind === "incompatible"
                ? "incompatible-runtime"
                : null;

  const message: string | null = !hostSupported
    ? "Private WS OMP runtime installation requires macOS or Linux with Python 3.12+."
    : changing
      ? "WS OMP runtime maintenance is in progress."
      : busy
        ? "WS OMP runtime is busy with active work or sign-in."
        : deactivationIncomplete
          ? "Previous WS OMP deactivation did not finish removing the launcher; retry deactivate."
          : inspection.kind === "missing"
            ? "WS OMP runtime is not installed."
            : inspection.kind === "invalid"
              ? "WS OMP runtime receipt or binary verification failed."
              : inspection.kind === "incompatible"
                ? OMP_GATEWAY_PROTOCOL.incompatibleRuntimeMessage
                : null;

  return {
    revision,
    receiptIdentity: inspection.receiptIdentity,
    phase,
    activeVersion: inspection.active?.version ?? null,
    previousVersion: inspection.previous?.version ?? null,
    canInstall: hostSupported && !changing && !busy && inspection.kind === "missing",
    canUpdate: hostSupported && !changing && !busy && inspection.kind !== "missing",
    canRollback: hostSupported && !changing && !busy && inspection.canRollback,
    canDeactivate: deactivateBlockedReason === null,
    deactivateBlockedReason,
    managedCapabilitySupported: hostSupported && !changing && inspection.kind === "ready",
    reason,
    message,
  };
}

const discoverWsOmpPython = Effect.fn("discoverWsOmpPython")(function* (env: NodeJS.ProcessEnv) {
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (platform === "win32") {
    return null;
  }
  for (const candidate of [
    ...(platform === "darwin"
      ? [
          "/opt/homebrew/bin/python3.14",
          "/opt/homebrew/bin/python3.13",
          "/opt/homebrew/bin/python3.12",
        ]
      : []),
    "python3.14",
    "python3.13",
    "python3.12",
    "python3",
  ]) {
    const resolved = yield* resolveCommandPath(candidate, { env }).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!resolved) continue;
    const usable = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          resolved,
          ["-c", "import sys; sys.exit(0 if sys.version_info >= (3,12) else 1)"],
          { env, extendEnv: true },
        ),
      );
      return Number(yield* child.exitCode) === 0;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption("2 seconds"),
      Effect.map((result) => Option.getOrElse(result, () => false)),
      Effect.orElseSucceed(() => false),
    );
    if (usable) return resolved;
  }
  return null;
});

function buildWsOmpRuntimeArgs(paths: WsOmpRuntimePaths): ReadonlyArray<string> {
  return ["-c", WS_OMP_RUNTIME_SOURCE, "--ws-root", paths.root, "--ws-channel", paths.channelMajor];
}

function ownerOperationLabel(operation: WsOmpMaintenanceOperation): string {
  switch (operation) {
    case "install":
      return "Install private WS OMP runtime";
    case "update":
      return "Update private WS OMP runtime";
    case "rollback":
      return "Roll back private WS OMP runtime";
    case "deactivate":
      return "Deactivate private WS OMP runtime";
  }
}

/**
 * Resolves owner-level WS OMP runtime maintenance commands at `<baseDir>/runtime/ws-omp`
 * without requiring any ordinary OMP provider instance to be configured or enabled.
 */
export const resolveWsOmpOwnerMaintenance = Effect.fn("resolveWsOmpOwnerMaintenance")(
  function* (input: { readonly baseDir: string; readonly env: NodeJS.ProcessEnv }) {
    const path = yield* Path.Path;
    const paths = wsOmpRuntimePaths(path, input.baseDir);
    const python = yield* discoverWsOmpPython(input.env);
    if (python === null) {
      return {
        supported: false,
        root: paths.root,
        channelMajor: paths.channelMajor,
        launcherPath: paths.launcherPath,
        lockKey: paths.lockKey,
        manualCommand: WS_OMP_MANUAL_COMMAND,
      } satisfies WsOmpOwnerMaintenanceResolution;
    }
    const runtimeArgs = buildWsOmpRuntimeArgs(paths);
    return {
      supported: true,
      root: paths.root,
      channelMajor: paths.channelMajor,
      launcherPath: paths.launcherPath,
      lockKey: paths.lockKey,
      executable: python,
      commandFor: (
        operation: WsOmpMaintenanceOperation,
        commandOptions?: { readonly expectedReceiptIdentity?: string },
      ) => ({
        operation,
        command: ownerOperationLabel(operation),
        executable: python,
        args: [
          ...runtimeArgs,
          ...(commandOptions?.expectedReceiptIdentity !== undefined
            ? ["--ws-expected-receipt", commandOptions.expectedReceiptIdentity]
            : []),
          operation,
        ],
        lockKey: paths.lockKey,
        env: input.env,
        root: paths.root,
        launcherPath: paths.launcherPath,
      }),
    } satisfies WsOmpOwnerMaintenanceResolution;
  },
);

export const resolveWsOmpMaintenance = Effect.fn("resolveWsOmpMaintenance")(function* (input: {
  readonly baseDir: string;
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly withRuntimeChange: NonNullable<
    NonNullable<ProviderMaintenanceCapabilities["update"]>["withRuntimeChange"]
  >;
}) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const paths = wsOmpRuntimePaths(path, input.baseDir);
  const runtimeArgs = buildWsOmpRuntimeArgs(paths);
  const python = yield* discoverWsOmpPython(input.env);
  const lookupLatestVersion =
    python === null
      ? Effect.succeed(null)
      : Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(python, [...runtimeArgs, "check"], {
              env: input.env,
              extendEnv: true,
            }),
          );
          const [stdout, code] = yield* Effect.all(
            [
              collectUint8StreamText({ stream: child.stdout, maxBytes: 256 }),
              child.exitCode,
              Stream.runDrain(child.stderr),
            ],
            { concurrency: "unbounded" },
          );
          const value = stdout.text.trim();
          return Number(code) === 0 && !stdout.truncated && WS_OMP_VERSION_RE.test(value)
            ? value
            : null;
        }).pipe(
          Effect.scoped,
          Effect.timeoutOption("15 seconds"),
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        );
  return {
    provider: ProviderDriverKind.make("omp"),
    packageName: null,
    latestVersion: null,
    lookupLatestVersion,
    latestVersionCacheKey: `ws-omp-private:${paths.channelMajor}:${paths.root}`,
    compareVersions: compareWsOmpVersions,
    installPath: paths.launcherPath,
    update:
      python === null
        ? null
        : {
            command: "Install/update private WS OMP",
            executable: python,
            args: [...runtimeArgs, "update"],
            lockKey: paths.lockKey,
            env: input.env,
            ...(input.binaryPath !== paths.launcherPath
              ? {
                  binaryPathAfterUpdate: {
                    expected: input.binaryPath,
                    fallback: "omp",
                    installed: paths.launcherPath,
                  },
                  withRuntimeChange: input.withRuntimeChange,
                }
              : {}),
          },
    ...(python === null ? { manualCommand: WS_OMP_MANUAL_COMMAND } : {}),
  } satisfies ProviderMaintenanceCapabilities;
});
