import {
  ProviderSetupError,
  type ProviderInstanceId,
  type ProviderAuthMethod,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import {
  ManagedGatewayChildRecoveryError,
  ManagedGatewayChildRecoveryReason,
  OMP_GATEWAY_PROTOCOL,
  acquireManagedGatewayProfileLease,
  deriveWsOmpRuntimeStatus,
  ensureAllManagedGatewayChildrenGone,
  ensureManagedGatewayChildGone,
  inspectWsOmpRuntimeRoot,
  parseManagedOAuthCallbackInput,
  resolveWsOmpOwnerMaintenance,
  spawnManagedOmpGatewayProcess,
  validateAccountTransition,
  wsOmpRuntimePaths,
  type ManagedGatewayProcessInspector,
  type OmpGatewayAccountSnapshot,
  type OmpGatewayAccountTransitionSource,
  type OmpGatewayAuthAuthorizeInfo,
  type OmpGatewayAuthFailureCode,
  type OmpGatewayDeadlineFactory,
  OmpGatewayExchangeError,
  type OmpGatewayExchangeReply,
  type OmpGatewayExchangeRequest,
  type OmpGatewayProcess,
  OmpGatewayProcessError,
  type WsOmpActivationReceipt,
  type WsOmpMaintenanceOperation,
  type WsOmpRuntimeInspection,
  type WsOmpRuntimeStatus,
} from "@t3tools/provider-omp/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ModelGateway from "./ModelGateway.ts";

const PRESET_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PRIVATE_AUTH_FILES = [
  "auth.sqlite",
  "auth.sqlite-wal",
  "auth.sqlite-shm",
  "auth.sqlite-journal",
  "auth.sqlite.lock",
] as const;
const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;
const MANAGED_OAUTH_METHOD_ID = "claude-subscription-oauth";
const isOmpGatewayProcessError = Schema.is(OmpGatewayProcessError);
const isManagedGatewayChildRecoveryError = Schema.is(ManagedGatewayChildRecoveryError);

const SIGNED_OUT_ACCOUNT: OmpGatewayAccountSnapshot = {
  credentialGeneration: 0,
  state: "signed-out",
  accountLabel: null,
  lineageTag: null,
  authorizedAt: null,
  estimatedExpiresAt: null,
  invalidatedReason: null,
  refresherActive: false,
};

export class OmpGatewaySignInError extends Schema.TaggedError<
  OmpGatewaySignInError,
  { readonly brand: unique symbol }
>()("OmpGatewaySignInError", {
  reason: Schema.Literals([
    "feature-disabled",
    "invalid-profile-id",
    "profile-conflict",
    "runtime-missing",
    "incompatible-runtime",
    "runtime-changing",
    "drain-deferred",
    "stale-revision",
    "busy",
    "drain-timeout",
    "drain-failed",
    "port-in-use",
    "sign-in-in-progress",
    "stale-flow",
    "child-generation-mismatch",
    "child-failed",
    "profile-fenced",
    "cleanup-pending",
    "cleanup-store-unavailable",
    "cleanup-failed",
  ]),
  recoveryReason: Schema.optionalKey(ManagedGatewayChildRecoveryReason),
  recordPath: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.detail !== undefined) {
      return this.detail;
    }
    switch (this.reason) {
      case "feature-disabled":
        return "Claude subscription gateway support is not enabled on this server.";
      case "invalid-profile-id":
        return "Invalid managed gateway preset identifier.";
      case "profile-conflict":
        return "Another managed Claude gateway preset is already active on this server.";
      case "runtime-missing":
        return "Private WS OMP runtime is not installed.";
      case "incompatible-runtime":
        return OMP_GATEWAY_PROTOCOL.incompatibleRuntimeMessage;
      case "runtime-changing":
        return "WS OMP runtime maintenance is currently in progress.";
      case "drain-deferred":
        return "Managed WS OMP runtime activation is waiting for the previous child process to exit.";
      case "stale-revision":
        return "WS OMP runtime state changed. Refresh and try again.";
      case "busy":
        return "WS OMP runtime is busy with an active turn or sign-in.";
      case "drain-timeout":
        return "Managed WS OMP gateway did not finish draining before the maintenance deadline.";
      case "drain-failed":
        return "Managed WS OMP gateway did not confirm refresh persistence, store close, lease release, and clean exit.";
      case "port-in-use":
        return OMP_GATEWAY_PROTOCOL.portInUseMessage;
      case "sign-in-in-progress":
        return "A Claude subscription sign-in is already in progress.";
      case "stale-flow":
        return "This sign-in flow is no longer active for this client.";
      case "child-generation-mismatch":
        return "Managed gateway child generation is stale.";
      case "child-failed":
        return "Managed WS OMP gateway process failed.";
      case "profile-fenced":
        return "Managed Claude gateway profile is disabled or awaiting cleanup.";
      case "cleanup-pending":
        return "Managed Claude gateway sign-out or removal was accepted and fenced admission; retry once the in-flight child start aborts to finish cleanup.";
      case "cleanup-store-unavailable":
        return "Durable profile cleanup state persistence (package C3) is not configured on this server.";
      case "cleanup-failed":
        return "Could not finish cleaning up the private managed gateway profile.";
    }
  }
}

const isOmpGatewaySignInError = Schema.is(OmpGatewaySignInError);
const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

function mapRecoveryError(
  reason: OmpGatewaySignInError["reason"],
  cause: ManagedGatewayChildRecoveryError,
): OmpGatewaySignInError {
  return new OmpGatewaySignInError({
    reason,
    recoveryReason: cause.reason,
    ...(cause.recordPath === undefined ? {} : { recordPath: cause.recordPath }),
    detail: cause.message,
    cause,
  });
}

export type OmpGatewayProfileAdmissionState =
  | "disabled"
  | "signing-out"
  | "sign-out-pending-cleanup"
  | "removing"
  | "remove-pending-cleanup";

/**
 * Durable profile admission & cleanup fence persistence seam owned by Package C3.
 * While absent in C1b, durable disable/sign-out/removal operations refuse with
 * `cleanup-store-unavailable` rather than claiming completed cleanup without a durable guard.
 */
export interface OmpGatewayProfileStateStore {
  readonly getState: (
    presetId: string,
  ) => Effect.Effect<OmpGatewayProfileAdmissionState | null, OmpGatewaySignInError>;
  readonly setState: (
    presetId: string,
    state: OmpGatewayProfileAdmissionState | null,
  ) => Effect.Effect<void, OmpGatewaySignInError>;
}

export interface OmpGatewayGrantRevocation {
  readonly profileId: string;
  readonly childGeneration: number;
  readonly credentialGeneration: number;
  readonly reason:
    | "account-invalidated"
    | "account-expired"
    | "account-signed-out"
    | "credential-rotated"
    | "child-exited"
    | "runtime-replaced"
    | "maintenance"
    | "disabled"
    | "signed-out"
    | "removed";
}

export interface OmpGatewayAccountStatus {
  readonly profileId: string | null;
  readonly childGeneration: number | null;
  readonly account: OmpGatewayAccountSnapshot;
}

export type OmpGatewaySignInOutcome =
  | { readonly status: "completed"; readonly account: OmpGatewayAccountSnapshot }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly code: OmpGatewayAuthFailureCode };

export interface OmpGatewayStartedSignIn {
  readonly flowId: string;
  readonly profileId: string;
  readonly childGeneration: number;
  readonly mode: "local-callback" | "manual-only";
  readonly authorize: OmpGatewayAuthAuthorizeInfo;
  readonly outcome: Effect.Effect<OmpGatewaySignInOutcome>;
}

export type OmpGatewayManualCallbackResult =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason:
        | "empty"
        | "invalid-target"
        | "invalid-callback"
        | "state-mismatch"
        | "flow-not-found"
        | "already-settled"
        | "invalid-code";
      readonly message: string;
    };

export interface OmpGatewayLaunchSpec {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly extraEnv?: NodeJS.ProcessEnv;
}

export interface OmpGatewaySignInOptions {
  /** Production default is `false` until C4 enables Part B (Addendum P2-1). */
  readonly enabled?: boolean;
  readonly verifyManagedReceipt?: (receipt: WsOmpActivationReceipt) => boolean;
  readonly resolveLaunchSpec?: (
    inspection: Extract<WsOmpRuntimeInspection, { kind: "ready" }>,
    profileDir: string,
  ) => OmpGatewayLaunchSpec;
  readonly hostSupportedOverride?: boolean;
  readonly drainTimeoutMs?: number;
  readonly controlTimeoutMs?: number;
  readonly cancelTerminalDeadlineMs?: number;
  readonly startupTimeoutMs?: number;
  readonly authTimeoutMs?: number;
  readonly deadlineFactory?: OmpGatewayDeadlineFactory;
  readonly processInspector?: ManagedGatewayProcessInspector;
  /** Durable admission/cleanup state store (provided by C3; absent in pre-C3 server wiring). */
  readonly profileStateStore?: OmpGatewayProfileStateStore;
  readonly env?: NodeJS.ProcessEnv;
}

export interface OmpGatewaySignInShape {
  /** Whether Part B managed Claude gateway support is enabled on this owner. */
  readonly isEnabled: boolean;
  /** Returns the owner-only private profile directory path for a validated preset ID. */
  readonly profileDirFor: (presetId: string) => Effect.Effect<string, OmpGatewaySignInError>;
  /** Inspects the shared WS OMP root and returns safe owner status without spawning a child. */
  readonly getRuntimeStatus: (options?: {
    readonly sharedWithOmpInstance?: boolean;
  }) => Effect.Effect<WsOmpRuntimeStatus>;
  /** Returns the latest cached safe account snapshot and active child generation. */
  readonly getAccountStatus: Effect.Effect<OmpGatewayAccountStatus>;
  readonly runtimeStatusChanges: Stream.Stream<WsOmpRuntimeStatus>;
  readonly accountUpdates: Stream.Stream<OmpGatewayAccountStatus>;
  readonly grantRevocations: Stream.Stream<OmpGatewayGrantRevocation>;
  /**
   * Acquires a turn-lifetime run lease covering tool-call gaps so maintenance immediately
   * returns `busy` rather than draining mid-turn.
   */
  readonly withManagedRun: <A, E, R>(
    presetId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | OmpGatewaySignInError, R>;
  /** Opens a Responses exchange on the verified managed child for `presetId`. */
  readonly openExchange: (
    presetId: string,
    request: OmpGatewayExchangeRequest & { readonly expectedChildGeneration?: number },
  ) => Effect.Effect<
    OmpGatewayExchangeReply & { readonly childGeneration: number },
    OmpGatewaySignInError | OmpGatewayProcessError | OmpGatewayExchangeError,
    Scope.Scope
  >;
  /** Starts an interactive OAuth sign-in flow (`local-callback` reserves port 54545 before bind). */
  readonly startSignIn: (input: {
    readonly presetId: string;
    readonly ownerSessionId: string;
    readonly mode: "local-callback" | "manual-only";
    readonly flowId?: string;
    readonly onVerifying?: Effect.Effect<void>;
  }) => Effect.Effect<OmpGatewayStartedSignIn, OmpGatewaySignInError>;
  /** Validates (Addendum P3-1) and submits manual OAuth input to the matching active flow. */
  readonly submitManualCallback: (input: {
    readonly flowId: string;
    readonly ownerSessionId: string;
    readonly input: string;
  }) => Effect.Effect<OmpGatewayManualCallbackResult, OmpGatewaySignInError>;
  /** Cancels the active sign-in flow and invalidates late completions. */
  readonly cancelSignIn: (input: {
    readonly flowId: string;
    readonly ownerSessionId: string;
  }) => Effect.Effect<void, OmpGatewaySignInError>;
  /** Disables the preset, revokes grants, drains/stops the child, and preserves the private profile. */
  readonly disableProfile: (presetId: string) => Effect.Effect<void, OmpGatewaySignInError>;
  /** Re-enables a previously disabled preset (refused while cleanup is pending). */
  readonly enableProfile: (presetId: string) => Effect.Effect<void, OmpGatewaySignInError>;
  /** Signs out the profile (using the child when ready, or owner-local SQLite cleanup otherwise). */
  readonly signOutProfile: (
    presetId: string,
  ) => Effect.Effect<OmpGatewayAccountSnapshot, OmpGatewaySignInError>;
  /** Revokes grants, drains/stops the child, and removes the private profile directory (retryable). */
  readonly removeProfile: (presetId: string) => Effect.Effect<void, OmpGatewaySignInError>;
  /**
   * Coordinates shared WS OMP root maintenance: atomically rejects if busy/stale, fences new
   * admission, drains any idle managed child (deferring activation if drain times out), runs the
   * maintenance action, and re-verifies the active receipt before re-opening admission.
   */
  readonly withRuntimeMaintenance: <A, E, R>(input: {
    readonly operation: WsOmpMaintenanceOperation;
    readonly expectedRevision?: number;
    readonly expectedReceiptIdentity?: string;
    readonly allowWhenDisabled?: boolean;
    readonly sharedWithOmpInstance?: boolean;
    readonly run: Effect.Effect<A, E, R>;
  }) => Effect.Effect<
    { readonly value: A; readonly status: WsOmpRuntimeStatus },
    E | OmpGatewaySignInError,
    R
  >;
  /** Builds a `ProviderAuthController` backed by `ProviderAuthFlow.make` for C3 integration. */
  readonly makeAuthController: (input: {
    readonly presetId: string;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<ProviderAuthController, never, Scope.Scope | SecureRandom.SecureRandom>;
}

export class OmpGatewaySignIn extends Context.Service<OmpGatewaySignIn, OmpGatewaySignInShape>()(
  "t3/gateway/OmpGatewaySignIn",
) {}

interface RunningChildRecord {
  readonly profileId: string;
  readonly childGeneration: number;
  readonly receipt: WsOmpActivationReceipt;
  readonly process: OmpGatewayProcess;
  readonly scope: Scope.Closeable;
  lastAccount: OmpGatewayAccountSnapshot;
  exitWatcher: Fiber.Fiber<void>;
  accountWatcher: Fiber.Fiber<void>;
  intentionalStop: boolean;
}

interface ActiveSignInRecord {
  readonly flowId: string;
  readonly profileId: string;
  readonly ownerSessionId: string;
  readonly childGeneration: number;
  readonly mode: "local-callback" | "manual-only";
  readonly expectedState: string;
  readonly flowScope: Scope.Closeable;
  readonly completion: Deferred.Deferred<OmpGatewaySignInOutcome>;
  cancelled: boolean;
  settled: boolean;
}

interface HeldCallbackPortLease {
  readonly flowId: string;
  readonly childGeneration: number;
  readonly scope: Scope.Closeable;
  released: boolean;
}

interface StartingChildClaim {
  readonly profileId: string;
  readonly result: Deferred.Deferred<RunningChildRecord, OmpGatewaySignInError>;
  fenced: boolean;
  fenceDrainReason: "disable" | "remove" | null;
}

interface StartingSignInClaim {
  readonly flowId: string;
  readonly profileId: string;
  fenced: boolean;
}

function accountSnapshotsEqual(
  a: OmpGatewayAccountSnapshot,
  b: OmpGatewayAccountSnapshot,
): boolean {
  return (
    a.credentialGeneration === b.credentialGeneration &&
    a.state === b.state &&
    a.accountLabel === b.accountLabel &&
    a.lineageTag === b.lineageTag &&
    a.authorizedAt === b.authorizedAt &&
    a.estimatedExpiresAt === b.estimatedExpiresAt &&
    a.invalidatedReason === b.invalidatedReason &&
    a.refresherActive === b.refresherActive
  );
}

function receiptsMatch(a: WsOmpActivationReceipt, b: WsOmpActivationReceipt): boolean {
  return (
    a.version === b.version &&
    a.releaseTag === b.releaseTag &&
    a.ompCommit === b.ompCommit &&
    a.t3Commit === b.t3Commit &&
    a.sha256 === b.sha256 &&
    a.binarySha256 === b.binarySha256
  );
}

function validatePresetId(presetId: string): boolean {
  return (
    PRESET_ID_RE.test(presetId) &&
    presetId !== "." &&
    presetId !== ".." &&
    !presetId.includes("/") &&
    !presetId.includes("\\")
  );
}

const make = Effect.fn("OmpGatewaySignIn.make")(function* (options: OmpGatewaySignInOptions = {}) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const modelGateway = yield* ModelGateway.ModelGateway;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const ownerScope = yield* Effect.scope;

  const enabled = options.enabled ?? false;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  // R-DEADLINE-12: production parent MUST NOT configure cancelTerminalDeadlineMs below 15_000 ms.
  const cancelTerminalDeadlineMs =
    options.cancelTerminalDeadlineMs !== undefined &&
    Number.isFinite(options.cancelTerminalDeadlineMs)
      ? Math.max(
          OMP_GATEWAY_PROTOCOL.cancelTerminalDeadlineMs,
          Math.floor(options.cancelTerminalDeadlineMs),
        )
      : OMP_GATEWAY_PROTOCOL.cancelTerminalDeadlineMs;
  const hostEnv = options.env ?? process.env;
  const runtimePaths = wsOmpRuntimePaths(path, config.baseDir);

  const stateLock = yield* Semaphore.make(1);
  const runtimeStatusPubSub = yield* PubSub.sliding<WsOmpRuntimeStatus>(64);
  const accountStatusPubSub = yield* PubSub.sliding<OmpGatewayAccountStatus>(64);
  const grantRevocationsPubSub = yield* PubSub.bounded<OmpGatewayGrantRevocation>(128);

  const accountStatusRef = yield* SubscriptionRef.make<OmpGatewayAccountStatus>({
    profileId: null,
    childGeneration: null,
    account: SIGNED_OUT_ACCOUNT,
  });

  let runtimeRevision = 0;
  let nextChildGeneration = 0;
  let activeProfileId: string | null = null;
  let runningChild: RunningChildRecord | null = null;
  let startingChild: StartingChildClaim | null = null;
  const inFlightChildScopes = new Set<Scope.Closeable>();
  let activeSignIn: ActiveSignInRecord | null = null;
  let startingSignIn: StartingSignInClaim | null = null;
  let cancellingSignIn: { readonly flowId: string; readonly profileId: string } | null = null;
  let heldCallbackPortLease: HeldCallbackPortLease | null = null;
  const activeRunLeases = new Set<symbol>();
  const profileFences = new Map<string, OmpGatewayProfileAdmissionState>();
  let maintenanceFence: "open" | "changing" | "drain-deferred" = "open";
  let deferredChildGeneration: number | null = null;
  let lastKnownCredentialGeneration = 0;

  const resolveHostSupported = Effect.fnUntraced(function* () {
    if (options.hostSupportedOverride !== undefined) {
      return options.hostSupportedOverride;
    }
    const resolution = yield* resolveWsOmpOwnerMaintenance({
      baseDir: config.baseDir,
      env: hostEnv,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return resolution.supported;
  });

  const inspectRuntime = Effect.fnUntraced(function* () {
    return yield* inspectWsOmpRuntimeRoot({
      baseDir: config.baseDir,
      ...(options.verifyManagedReceipt === undefined
        ? {}
        : { verifyManagedReceipt: options.verifyManagedReceipt }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  const isBusyNow = Effect.fnUntraced(function* () {
    if (
      activeRunLeases.size > 0 ||
      activeSignIn !== null ||
      startingSignIn !== null ||
      cancellingSignIn !== null ||
      startingChild !== null
    ) {
      return true;
    }
    for (const fence of profileFences.values()) {
      if (fence === "signing-out" || fence === "removing") return true;
    }
    if (runningChild !== null && (yield* runningChild.process.activeExchangeCount) > 0) return true;
    return false;
  });

  const requireProfileStateStore = Effect.fnUntraced(function* () {
    if (options.profileStateStore === undefined) {
      return yield* new OmpGatewaySignInError({ reason: "cleanup-store-unavailable" });
    }
    return options.profileStateStore;
  });

  const readProfileFence = Effect.fnUntraced(function* (presetId: string) {
    const inMemory = profileFences.get(presetId);
    if (inMemory !== undefined) return inMemory;
    if (options.profileStateStore === undefined) return null;
    const persisted = yield* options.profileStateStore.getState(presetId);
    if (persisted !== null) {
      profileFences.set(presetId, persisted);
    }
    return persisted;
  });

  const writeProfileFence = Effect.fnUntraced(function* (
    presetId: string,
    state: OmpGatewayProfileAdmissionState | null,
  ) {
    const store = yield* requireProfileStateStore();
    yield* store.setState(presetId, state);
    if (state === null) {
      profileFences.delete(presetId);
    } else {
      profileFences.set(presetId, state);
    }
  });

  const assertProfileAdmissible = Effect.fnUntraced(function* (presetId: string) {
    const fence = yield* readProfileFence(presetId);
    if (fence !== null) {
      return yield* new OmpGatewaySignInError({
        reason: "profile-fenced",
        detail: `Managed gateway profile cannot admit work while in state '${fence}'.`,
      });
    }
  });

  const assertProfileAdmissibleForChild = Effect.fnUntraced(function* (
    presetId: string,
    bypassFenceForSignOut: boolean,
  ) {
    const fence = yield* readProfileFence(presetId);
    if (fence === null) return;
    if (bypassFenceForSignOut && fence === "signing-out") return;
    return yield* new OmpGatewaySignInError({
      reason: "profile-fenced",
      detail: `Managed gateway profile cannot admit work while in state '${fence}'.`,
    });
  });

  const fenceStartingClaimsForProfile = (
    presetId: string,
    drainReason: "disable" | "remove",
  ): void => {
    if (startingChild !== null && startingChild.profileId === presetId) {
      startingChild.fenced = true;
      startingChild.fenceDrainReason = drainReason;
    }
    if (startingSignIn !== null && startingSignIn.profileId === presetId) {
      startingSignIn.fenced = true;
    }
  };

  const hasLiveWorkForChild = Effect.fnUntraced(function* (child: RunningChildRecord) {
    if (activeRunLeases.size > 0) return true;
    if (activeSignIn !== null && activeSignIn.childGeneration === child.childGeneration)
      return true;
    if (cancellingSignIn !== null && cancellingSignIn.profileId === child.profileId) return true;
    if ((yield* child.process.activeExchangeCount) > 0) return true;
    return false;
  });

  const computeRuntimeStatus = Effect.fnUntraced(function* (
    inspection: WsOmpRuntimeInspection,
    sharedWithOmpInstance: boolean,
  ) {
    const hostSupported = yield* resolveHostSupported();
    const busy = yield* isBusyNow();
    return deriveWsOmpRuntimeStatus({
      inspection,
      revision: runtimeRevision,
      hostSupported,
      changing: maintenanceFence !== "open",
      busy,
      sharedWithOmpInstance,
    });
  });

  const publishRuntimeStatus = Effect.fnUntraced(function* (
    sharedWithOmpInstance = false,
    bumpRevision = false,
  ) {
    if (bumpRevision) {
      runtimeRevision += 1;
    }
    const inspection = yield* inspectRuntime();
    const status = yield* computeRuntimeStatus(inspection, sharedWithOmpInstance);
    yield* PubSub.publish(runtimeStatusPubSub, status);
    return status;
  });

  const publishAccountStatus = Effect.fnUntraced(function* (status: OmpGatewayAccountStatus) {
    lastKnownCredentialGeneration = Math.max(
      lastKnownCredentialGeneration,
      status.account.credentialGeneration,
    );
    yield* SubscriptionRef.set(accountStatusRef, status);
    yield* PubSub.publish(accountStatusPubSub, status);
  });

  const emitGrantRevocation = Effect.fnUntraced(function* (event: OmpGatewayGrantRevocation) {
    yield* PubSub.publish(grantRevocationsPubSub, event);
  });

  const requireEnabled = Effect.fnUntraced(function* () {
    if (!enabled) {
      return yield* new OmpGatewaySignInError({ reason: "feature-disabled" });
    }
  });

  const profileDirFor = Effect.fn("OmpGatewaySignIn.profileDirFor")(function* (presetId: string) {
    if (!validatePresetId(presetId)) {
      return yield* new OmpGatewaySignInError({ reason: "invalid-profile-id" });
    }
    return path.join(config.stateDir, OMP_GATEWAY_PROTOCOL.privateProfileSubpath, presetId);
  });

  const releaseCallbackPortLease = Effect.fnUntraced(function* (match?: {
    readonly flowId?: string;
    readonly childGeneration?: number;
  }) {
    const lease = heldCallbackPortLease;
    if (lease === null || lease.released) return;
    if (match?.flowId !== undefined && lease.flowId !== match.flowId) return;
    if (match?.childGeneration !== undefined && lease.childGeneration !== match.childGeneration) {
      return;
    }
    lease.released = true;
    heldCallbackPortLease = null;
    yield* Scope.close(lease.scope, Exit.void).pipe(Effect.ignore);
  });

  const retireRunningChild = Effect.fn("OmpGatewaySignIn.retireRunningChild")(function* (input: {
    readonly child: RunningChildRecord;
    readonly drainReason: "maintenance" | "disable" | "remove" | "shutdown" | "runtime-replaced";
    readonly revocationReason: OmpGatewayGrantRevocation["reason"];
    readonly terminateOnDrainFailure: boolean;
  }) {
    const { child } = input;
    child.intentionalStop = true;
    const currentAccount = yield* child.process.currentAccount;
    yield* emitGrantRevocation({
      profileId: child.profileId,
      childGeneration: child.childGeneration,
      credentialGeneration: currentAccount.credentialGeneration,
      reason: input.revocationReason,
    });
    const drained = yield* child.process.drain(input.drainReason, drainTimeoutMs).pipe(Effect.exit);
    if (Exit.isSuccess(drained)) {
      yield* Fiber.interrupt(child.accountWatcher).pipe(Effect.ignore);
      yield* Fiber.interrupt(child.exitWatcher).pipe(Effect.ignore);
      yield* Scope.close(child.scope, Exit.void).pipe(Effect.ignore);
      if (runningChild === child) {
        runningChild = null;
      }
      yield* releaseCallbackPortLease({ childGeneration: child.childGeneration });
      return { ok: true as const };
    }
    if (input.terminateOnDrainFailure) {
      yield* child.process.terminate;
      yield* child.process.exited.pipe(Effect.ignore);
      yield* Fiber.interrupt(child.accountWatcher).pipe(Effect.ignore);
      yield* Fiber.interrupt(child.exitWatcher).pipe(Effect.ignore);
      yield* Scope.close(child.scope, Exit.void).pipe(Effect.ignore);
      if (runningChild === child) {
        runningChild = null;
      }
      yield* releaseCallbackPortLease({ childGeneration: child.childGeneration });
      return { ok: true as const };
    }
    const failure = Cause.squash(drained.cause);
    const reason =
      isOmpGatewayProcessError(failure) && failure.reason === "drain-timeout"
        ? ("drain-timeout" as const)
        : ("drain-failed" as const);
    return { ok: false as const, reason, cause: drained.cause };
  });

  // Always drain/terminate any active child cleanly when the server shuts down.
  yield* Scope.addFinalizer(
    ownerScope,
    Effect.suspend(() => {
      const flow = activeSignIn;
      const child = runningChild;
      return Effect.gen(function* () {
        if (flow !== null) {
          flow.cancelled = true;
          flow.settled = true;
          activeSignIn = null;
          if (child !== null && child.childGeneration === flow.childGeneration) {
            child.process.discardAuthFlow(flow.flowId);
          }
          yield* Deferred.succeed(flow.completion, { status: "cancelled" });
          yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
        }
        if (child !== null) {
          yield* retireRunningChild({
            child,
            drainReason: "shutdown",
            revocationReason: "child-exited",
            terminateOnDrainFailure: true,
          });
        }
        for (const pendingScope of Array.from(inFlightChildScopes)) {
          inFlightChildScopes.delete(pendingScope);
          yield* Scope.close(pendingScope, Exit.void).pipe(Effect.ignore);
        }
        yield* releaseCallbackPortLease();
      });
    }).pipe(Effect.ignore, Effect.uninterruptible),
  );

  const applyChildAccountSnapshot = Effect.fnUntraced(function* (
    record: RunningChildRecord,
    nextAccount: OmpGatewayAccountSnapshot,
    source: OmpGatewayAccountTransitionSource,
  ) {
    if (runningChild !== record) return false;
    const prev = record.lastAccount;
    if (accountSnapshotsEqual(prev, nextAccount)) {
      return true;
    }
    if (!validateAccountTransition(prev, nextAccount, source)) {
      yield* record.process.terminate;
      return false;
    }
    record.lastAccount = nextAccount;
    yield* publishAccountStatus({
      profileId: record.profileId,
      childGeneration: record.childGeneration,
      account: nextAccount,
    });
    if (nextAccount.state === "invalidated") {
      yield* emitGrantRevocation({
        profileId: record.profileId,
        childGeneration: record.childGeneration,
        credentialGeneration: nextAccount.credentialGeneration,
        reason: "account-invalidated",
      });
    } else if (nextAccount.state === "expired") {
      yield* emitGrantRevocation({
        profileId: record.profileId,
        childGeneration: record.childGeneration,
        credentialGeneration: nextAccount.credentialGeneration,
        reason: "account-expired",
      });
    } else if (nextAccount.state === "signed-out" && prev.state !== "signed-out") {
      yield* emitGrantRevocation({
        profileId: record.profileId,
        childGeneration: record.childGeneration,
        credentialGeneration: nextAccount.credentialGeneration,
        reason: "account-signed-out",
      });
    } else if (
      prev.state === "signed-in" &&
      nextAccount.state === "signed-in" &&
      prev.credentialGeneration !== nextAccount.credentialGeneration
    ) {
      yield* emitGrantRevocation({
        profileId: record.profileId,
        childGeneration: record.childGeneration,
        credentialGeneration: prev.credentialGeneration,
        reason: "credential-rotated",
      });
    }
    return true;
  });

  const attachChildWatchers = Effect.fnUntraced(function* (
    profileId: string,
    childGeneration: number,
    receipt: WsOmpActivationReceipt,
    processHandle: OmpGatewayProcess,
    childScope: Scope.Closeable,
  ) {
    const initialAccount = processHandle.ready.account;
    const record: RunningChildRecord = {
      profileId,
      childGeneration,
      receipt,
      process: processHandle,
      scope: childScope,
      lastAccount: initialAccount,
      exitWatcher: undefined as unknown as Fiber.Fiber<void>,
      accountWatcher: undefined as unknown as Fiber.Fiber<void>,
      intentionalStop: false,
    };
    runningChild = record;

    // Subscribe to processHandle.accountUpdates (which atomically prepends the child's latest
    // committed snapshot before subsequent updates) and reconcile before releasing stateLock so
    // updates arriving between ready and attachChildWatchers are never lost.
    const firstReconciled = yield* Deferred.make<void>();
    let sawInitial = false;
    const accountWatcher = yield* processHandle.accountUpdates.pipe(
      Stream.runForEach((nextAccount) =>
        Effect.gen(function* () {
          if (!sawInitial) {
            sawInitial = true;
            if (accountSnapshotsEqual(record.lastAccount, nextAccount)) {
              yield* publishAccountStatus({
                profileId,
                childGeneration,
                account: nextAccount,
              });
            } else {
              yield* applyChildAccountSnapshot(record, nextAccount, "account.updated");
            }
            yield* Deferred.succeed(firstReconciled, undefined);
            return;
          }
          yield* stateLock.withPermit(
            applyChildAccountSnapshot(record, nextAccount, "account.updated").pipe(Effect.asVoid),
          );
        }),
      ),
      Effect.ensuring(Deferred.succeed(firstReconciled, undefined)),
      Effect.ignore,
      Effect.forkIn(ownerScope),
    );
    record.accountWatcher = accountWatcher;
    yield* Deferred.await(firstReconciled);

    const exitWatcher = yield* processHandle.exited.pipe(
      Effect.exit,
      Effect.flatMap(() =>
        stateLock.withPermit(
          Effect.gen(function* () {
            const wasActive = runningChild === record;
            if (wasActive) {
              runningChild = null;
            }
            // If an active sign-in was bound to this exited child, fail it.
            if (activeSignIn !== null && activeSignIn.childGeneration === childGeneration) {
              const flow = activeSignIn;
              activeSignIn = null;
              flow.settled = true;
              yield* Deferred.succeed(flow.completion, {
                status: "failed",
                code: "profile-error",
              });
              yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
            }
            // Release any port 54545 lease owned by this child generation now that OS exit is confirmed,
            // even if activeSignIn already settled earlier (e.g., auth.failed { listenerClosed: false }).
            yield* releaseCallbackPortLease({ childGeneration });
            if (wasActive && !record.intentionalStop) {
              yield* emitGrantRevocation({
                profileId,
                childGeneration,
                credentialGeneration: record.lastAccount.credentialGeneration,
                reason: "child-exited",
              });
              yield* publishAccountStatus({
                profileId,
                childGeneration: null,
                account: {
                  ...record.lastAccount,
                  refresherActive: false,
                },
              });
            }
            yield* Fiber.interrupt(accountWatcher).pipe(Effect.ignore);
            yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
            // If maintenance was deferred on a drain timeout for this child, lift the fence after re-verifying the receipt.
            if (
              maintenanceFence === "drain-deferred" &&
              deferredChildGeneration === childGeneration
            ) {
              maintenanceFence = "open";
              deferredChildGeneration = null;
              yield* publishRuntimeStatus(false, true);
            }
          }),
        ),
      ),
      Effect.ignore,
      Effect.forkIn(ownerScope, { startImmediately: true }),
    );
    record.exitWatcher = exitWatcher;

    return record;
  });

  const ensureReadyChild = Effect.fn("OmpGatewaySignIn.ensureReadyChild")(function* (
    presetId: string,
    expectedChildGeneration?: number,
    bypassFenceForSignOut = false,
  ): Effect.fn.Return<RunningChildRecord, OmpGatewaySignInError> {
    yield* requireEnabled();
    const profileDir = yield* profileDirFor(presetId);

    // Phase 1: check fence & profile ownership and claim a single starting-child slot under
    // stateLock BEFORE any I/O so concurrent callers join one startup and maintenance sees busy.
    const claimDecision = yield* stateLock.withPermit(
      Effect.gen(function* () {
        yield* assertProfileAdmissibleForChild(presetId, bypassFenceForSignOut);
        if (maintenanceFence === "drain-deferred") {
          return yield* new OmpGatewaySignInError({ reason: "drain-deferred" });
        }
        if (maintenanceFence === "changing") {
          return yield* new OmpGatewaySignInError({ reason: "runtime-changing" });
        }
        if (activeProfileId !== null && activeProfileId !== presetId) {
          return yield* new OmpGatewaySignInError({ reason: "profile-conflict" });
        }
        if (startingChild !== null) {
          if (startingChild.profileId !== presetId) {
            return yield* new OmpGatewaySignInError({ reason: "profile-conflict" });
          }
          return { kind: "join" as const, deferred: startingChild.result };
        }
        const claim: StartingChildClaim = {
          profileId: presetId,
          result: yield* Deferred.make<RunningChildRecord, OmpGatewaySignInError>(),
          fenced: false,
          fenceDrainReason: null,
        };
        startingChild = claim;
        return { kind: "owner" as const, claim };
      }),
    );

    if (claimDecision.kind === "join") {
      return yield* Deferred.await(claimDecision.deferred);
    }

    const { claim } = claimDecision;
    // Phase 2: hold the shared-root gate continuously from receipt/SHA-256 verification through
    // launching the verified binary directly so no maintenance update can slip between them.
    const acquireAndCommit = installationGate.executeSharedRoot(
      runtimePaths.lockKey,
      Effect.gen(function* () {
        const inspection = yield* inspectRuntime();

        if (inspection.kind !== "ready") {
          yield* stateLock.withPermit(
            Effect.gen(function* () {
              if (runningChild !== null && !(yield* hasLiveWorkForChild(runningChild))) {
                yield* retireRunningChild({
                  child: runningChild,
                  drainReason: "runtime-replaced",
                  revocationReason: "runtime-replaced",
                  terminateOnDrainFailure: true,
                });
                yield* publishRuntimeStatus(false, true);
              }
            }),
          );
          return yield* new OmpGatewaySignInError({
            reason: inspection.kind === "missing" ? "runtime-missing" : "incompatible-runtime",
          });
        }

        const existingOrSpawn = yield* stateLock.withPermit(
          Effect.gen(function* () {
            if (claim.fenced) {
              return yield* new OmpGatewaySignInError({
                reason: "profile-fenced",
                detail: "Managed gateway profile was fenced while child startup was in flight.",
              });
            }
            yield* assertProfileAdmissibleForChild(presetId, bypassFenceForSignOut);
            if (maintenanceFence === "drain-deferred") {
              return yield* new OmpGatewaySignInError({ reason: "drain-deferred" });
            }
            if (maintenanceFence === "changing") {
              return yield* new OmpGatewaySignInError({ reason: "runtime-changing" });
            }
            if (activeProfileId !== null && activeProfileId !== presetId) {
              return yield* new OmpGatewaySignInError({ reason: "profile-conflict" });
            }
            if (runningChild !== null) {
              if (
                runningChild.profileId === presetId &&
                receiptsMatch(runningChild.receipt, inspection.active)
              ) {
                return { kind: "reuse" as const, child: runningChild };
              }
              // Out-of-band receipt replacement: never retire a child while live run leases,
              // exchanges, or sign-in are active; pinned live runs finish on their verified child.
              if (yield* hasLiveWorkForChild(runningChild)) {
                if (
                  expectedChildGeneration !== undefined &&
                  runningChild.profileId === presetId &&
                  runningChild.childGeneration === expectedChildGeneration
                ) {
                  return { kind: "reuse" as const, child: runningChild };
                }
                return yield* new OmpGatewaySignInError({ reason: "busy" });
              }
              yield* retireRunningChild({
                child: runningChild,
                drainReason: "runtime-replaced",
                revocationReason: "runtime-replaced",
                terminateOnDrainFailure: true,
              });
              yield* publishRuntimeStatus(false, true);
            }
            nextChildGeneration += 1;
            return { kind: "spawn" as const, generation: nextChildGeneration };
          }),
        );

        if (existingOrSpawn.kind === "reuse") {
          return existingOrSpawn.child;
        }

        const generation = existingOrSpawn.generation;
        // Confirm any previously recorded child for this profile has exited before spawning a replacement.
        yield* ensureManagedGatewayChildGone({
          profileDir,
          ...(options.processInspector === undefined
            ? {}
            : { inspector: options.processInspector }),
          ...(options.deadlineFactory === undefined
            ? {}
            : { deadlineFactory: options.deadlineFactory }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError((cause) =>
            mapRecoveryError(
              cause.reason === "owner-alive" ? "profile-conflict" : "child-failed",
              cause,
            ),
          ),
        );

        const childScope = yield* Scope.make();
        inFlightChildScopes.add(childScope);
        let committed = false;
        const launchSpec: OmpGatewayLaunchSpec = options.resolveLaunchSpec
          ? options.resolveLaunchSpec(inspection, profileDir)
          : { command: inspection.binaryPath };

        return yield* Effect.gen(function* () {
          const spawned = yield* spawnManagedOmpGatewayProcess({
            command: launchSpec.command,
            ...(launchSpec.args === undefined ? {} : { args: launchSpec.args }),
            profileId: presetId,
            profileDir,
            childGeneration: generation,
            hostEnv,
            ...(launchSpec.extraEnv === undefined ? {} : { extraEnv: launchSpec.extraEnv }),
            expectedProvenance: {
              runtimeVersion: inspection.active.version,
              ompCommit: inspection.active.ompCommit,
              t3Commit: inspection.active.t3Commit,
            },
            ...(options.startupTimeoutMs === undefined
              ? {}
              : { startupTimeoutMs: options.startupTimeoutMs }),
            ...(options.controlTimeoutMs === undefined
              ? {}
              : { controlTimeoutMs: options.controlTimeoutMs }),
            cancelTerminalDeadlineMs,
            ...(options.deadlineFactory === undefined
              ? {}
              : { deadlineFactory: options.deadlineFactory }),
            ...(options.processInspector === undefined
              ? {}
              : { processInspector: options.processInspector }),
            onCallbackClosed: ({ flowId }) =>
              releaseCallbackPortLease({ flowId, childGeneration: generation }),
          }).pipe(
            Scope.provide(childScope),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.mapError((cause) => {
              if (
                cause.reason === "incompatible-protocol" ||
                cause.reason === "incompatible-profile-format" ||
                cause.reason === "incompatible-provenance"
              ) {
                return new OmpGatewaySignInError({ reason: "incompatible-runtime", cause });
              }
              if (isManagedGatewayChildRecoveryError(cause.cause)) {
                return mapRecoveryError(
                  cause.cause.reason === "owner-alive" ? "profile-conflict" : "child-failed",
                  cause.cause,
                );
              }
              return new OmpGatewaySignInError({
                reason: "child-failed",
                detail: cause.message,
                cause,
              });
            }),
          );

          // Commit atomically under stateLock (uninterruptible so spawned handle is never leaked).
          const commitDecision = yield* stateLock
            .withPermit(
              Effect.gen(function* () {
                const fence = yield* readProfileFence(presetId);
                const fencedByProfile =
                  claim.fenced ||
                  (fence !== null && !(bypassFenceForSignOut && fence === "signing-out"));
                if (fencedByProfile) {
                  return {
                    kind: "abort" as const,
                    drainReason:
                      claim.fenceDrainReason ??
                      (fence === "removing" || fence === "remove-pending-cleanup"
                        ? ("remove" as const)
                        : ("disable" as const)),
                    error: new OmpGatewaySignInError({
                      reason: "profile-fenced",
                      detail:
                        fence !== null
                          ? `Managed gateway profile cannot admit work while in state '${fence}'.`
                          : "Managed gateway profile was fenced while child startup was in flight.",
                    }),
                  };
                }
                if (maintenanceFence !== "open") {
                  return {
                    kind: "abort" as const,
                    drainReason: "maintenance" as const,
                    error: new OmpGatewaySignInError({
                      reason:
                        maintenanceFence === "drain-deferred"
                          ? "drain-deferred"
                          : "runtime-changing",
                    }),
                  };
                }
                if (runningChild !== null) {
                  if (
                    runningChild.profileId === presetId &&
                    receiptsMatch(runningChild.receipt, inspection.active)
                  ) {
                    return { kind: "reuse-and-drop" as const, child: runningChild };
                  }
                  return {
                    kind: "abort" as const,
                    drainReason: "shutdown" as const,
                    error: new OmpGatewaySignInError({ reason: "profile-conflict" }),
                  };
                }
                activeProfileId = presetId;
                const attached = yield* attachChildWatchers(
                  presetId,
                  generation,
                  inspection.active,
                  spawned,
                  childScope,
                );
                runningChild = attached;
                inFlightChildScopes.delete(childScope);
                committed = true;
                return { kind: "committed" as const, child: attached };
              }),
            )
            .pipe(Effect.uninterruptible);

          if (commitDecision.kind === "committed") {
            return commitDecision.child;
          }
          // Drain or stop the uncommitted child outside stateLock and confirm OS exit
          // (removing managed-child.pid.json) before releasing the startingChild claim.
          yield* Effect.gen(function* () {
            const drainReason =
              commitDecision.kind === "abort" ? commitDecision.drainReason : "shutdown";
            const drained = yield* spawned.drain(drainReason, drainTimeoutMs).pipe(Effect.exit);
            if (Exit.isFailure(drained)) {
              yield* spawned.terminate;
              yield* spawned.exited.pipe(Effect.ignore);
            }
            yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
            inFlightChildScopes.delete(childScope);
          }).pipe(Effect.uninterruptible);
          if (commitDecision.kind === "reuse-and-drop") {
            return commitDecision.child;
          }
          return yield* commitDecision.error;
        }).pipe(
          Effect.onExit(() => {
            inFlightChildScopes.delete(childScope);
            return committed ? Effect.void : Scope.close(childScope, Exit.void).pipe(Effect.ignore);
          }),
        );
      }),
    );

    return yield* acquireAndCommit.pipe(
      Effect.onExit(
        Effect.fnUntraced(function* (exit) {
          if (startingChild === claim) {
            startingChild = null;
          }
          if (Exit.isSuccess(exit)) {
            yield* Deferred.succeed(claim.result, exit.value);
          } else {
            const failure = Cause.squash(exit.cause);
            const error = isOmpGatewaySignInError(failure)
              ? failure
              : new OmpGatewaySignInError({ reason: "child-failed", cause: failure });
            yield* Deferred.fail(claim.result, error);
          }
        }),
      ),
    );
  });

  const withManagedRun: OmpGatewaySignInShape["withManagedRun"] = Effect.fn(
    "OmpGatewaySignIn.withManagedRun",
  )(function* (presetId, effect) {
    yield* requireEnabled();
    yield* profileDirFor(presetId);
    const lease = Symbol("omp-gateway-run-lease");
    yield* stateLock.withPermit(
      Effect.gen(function* () {
        yield* assertProfileAdmissible(presetId);
        if (maintenanceFence === "drain-deferred") {
          return yield* new OmpGatewaySignInError({ reason: "drain-deferred" });
        }
        if (maintenanceFence === "changing") {
          return yield* new OmpGatewaySignInError({ reason: "runtime-changing" });
        }
        if (activeProfileId !== null && activeProfileId !== presetId) {
          return yield* new OmpGatewaySignInError({ reason: "profile-conflict" });
        }
        activeRunLeases.add(lease);
      }),
    );
    return yield* effect.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          activeRunLeases.delete(lease);
        }),
      ),
    );
  });

  const openExchange: OmpGatewaySignInShape["openExchange"] = Effect.fn(
    "OmpGatewaySignIn.openExchange",
  )(function* (presetId, request) {
    yield* requireEnabled();
    const child = yield* ensureReadyChild(presetId, request.expectedChildGeneration);
    if (
      request.expectedChildGeneration !== undefined &&
      child.childGeneration !== request.expectedChildGeneration
    ) {
      return yield* new OmpGatewaySignInError({ reason: "child-generation-mismatch" });
    }
    // Defense-in-depth local refusal against the reconciled child account snapshot so known-stale
    // or non-signed-in credentials are rejected immediately without touching the child pipe.
    const currentAccount = child.lastAccount;
    if (currentAccount.state === "signed-out") {
      return yield* new OmpGatewayExchangeError({
        exchangeId: request.exchangeId,
        phase: "pre-headers",
        code: "signed-out",
      });
    }
    if (currentAccount.state === "expired") {
      return yield* new OmpGatewayExchangeError({
        exchangeId: request.exchangeId,
        phase: "pre-headers",
        code: "sign-in-expired",
      });
    }
    if (currentAccount.state === "invalidated") {
      return yield* new OmpGatewayExchangeError({
        exchangeId: request.exchangeId,
        phase: "pre-headers",
        code: "sign-in-invalidated",
      });
    }
    if (currentAccount.credentialGeneration !== request.credentialGeneration) {
      return yield* new OmpGatewayExchangeError({
        exchangeId: request.exchangeId,
        phase: "pre-headers",
        code: "credential-generation-mismatch",
      });
    }
    if (currentAccount.lineageTag !== request.lineageTag) {
      return yield* new OmpGatewayExchangeError({
        exchangeId: request.exchangeId,
        phase: "pre-headers",
        code: "lineage-mismatch",
      });
    }
    const { expectedChildGeneration: _expected, ...exchangeRequest } = request;
    const reply = yield* child.process.openExchange(exchangeRequest);
    return { ...reply, childGeneration: child.childGeneration };
  });

  const startSignIn: OmpGatewaySignInShape["startSignIn"] = Effect.fn(
    "OmpGatewaySignIn.startSignIn",
  )(function* (input) {
    yield* requireEnabled();
    yield* profileDirFor(input.presetId);
    const flowId =
      input.flowId ??
      (yield* random
        .uuidV4()
        .pipe(
          Effect.mapError((cause) => new OmpGatewaySignInError({ reason: "child-failed", cause })),
        ));

    // Claim a single starting sign-in under stateLock BEFORE any I/O so concurrent sign-in
    // attempts fail immediately and maintenance sees busy while auth.start is in flight.
    const signInClaim: StartingSignInClaim = {
      flowId,
      profileId: input.presetId,
      fenced: false,
    };
    yield* stateLock.withPermit(
      Effect.gen(function* () {
        yield* assertProfileAdmissible(input.presetId);
        if (maintenanceFence === "drain-deferred") {
          return yield* new OmpGatewaySignInError({ reason: "drain-deferred" });
        }
        if (maintenanceFence === "changing") {
          return yield* new OmpGatewaySignInError({ reason: "runtime-changing" });
        }
        if (activeProfileId !== null && activeProfileId !== input.presetId) {
          return yield* new OmpGatewaySignInError({ reason: "profile-conflict" });
        }
        if (activeSignIn !== null || startingSignIn !== null || cancellingSignIn !== null) {
          return yield* new OmpGatewaySignInError({ reason: "sign-in-in-progress" });
        }
        startingSignIn = signInClaim;
      }),
    );

    return yield* Effect.gen(function* () {
      const child = yield* ensureReadyChild(input.presetId);
      yield* stateLock.withPermit(
        Effect.gen(function* () {
          if (signInClaim.fenced) {
            return yield* new OmpGatewaySignInError({
              reason: "profile-fenced",
              detail: "Managed gateway profile was fenced while sign-in startup was in flight.",
            });
          }
          yield* assertProfileAdmissible(input.presetId);
          if (maintenanceFence !== "open") {
            return yield* new OmpGatewaySignInError({
              reason: maintenanceFence === "drain-deferred" ? "drain-deferred" : "runtime-changing",
            });
          }
          if (runningChild !== child) {
            return yield* new OmpGatewaySignInError({ reason: "runtime-changing" });
          }
        }),
      );

      // Reserve port 54545 BEFORE instructing the child to bind the local callback server,
      // and track the lease independently of activeSignIn so post-settlement closure is honored.
      let heldLease: HeldCallbackPortLease | null = null;
      if (input.mode === "local-callback") {
        const leaseScope = yield* Scope.make();
        const reserved = yield* modelGateway
          .reserveCallbackPort(OMP_GATEWAY_PROTOCOL.oauthCallbackPort)
          .pipe(Scope.provide(leaseScope), Effect.exit);
        if (Exit.isFailure(reserved)) {
          yield* Scope.close(leaseScope, Exit.void).pipe(Effect.ignore);
          return yield* new OmpGatewaySignInError({ reason: "port-in-use" });
        }
        heldLease = {
          flowId,
          childGeneration: child.childGeneration,
          scope: leaseScope,
          released: false,
        };
        heldCallbackPortLease = heldLease;
      }

      const flowScope = yield* Scope.make();
      const startedExit = yield* child.process
        .startAuth({
          flowId,
          mode: input.mode,
          ...(options.authTimeoutMs === undefined ? {} : { timeoutMs: options.authTimeoutMs }),
        })
        .pipe(Scope.provide(flowScope), Effect.exit);

      if (Exit.isFailure(startedExit)) {
        yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
        if (heldLease !== null && !heldLease.released) {
          // auth.start may have bound port 54545 before timing out or breaking the pipe:
          // confirm child OS exit BEFORE releasing the port 54545 reservation (R-AUTH-7).
          yield* child.process.terminate;
          yield* child.process.exited.pipe(Effect.ignore);
          yield* releaseCallbackPortLease({ flowId, childGeneration: child.childGeneration });
        }
        if (signInClaim.fenced) {
          return yield* new OmpGatewaySignInError({
            reason: "profile-fenced",
            detail: "Managed gateway profile was fenced while sign-in startup was in flight.",
          });
        }
        return yield* new OmpGatewaySignInError({
          reason: "child-failed",
          detail: "Could not start Claude subscription sign-in.",
        });
      }

      const started = startedExit.value;
      if (!started.ok) {
        yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
        if (heldLease !== null && !heldLease.released) {
          if (started.listenerClosed) {
            yield* releaseCallbackPortLease({ flowId, childGeneration: child.childGeneration });
          } else {
            yield* child.process.terminate;
            yield* child.process.exited.pipe(Effect.ignore);
            yield* releaseCallbackPortLease({ flowId, childGeneration: child.childGeneration });
          }
        }
        if (signInClaim.fenced) {
          return yield* new OmpGatewaySignInError({
            reason: "profile-fenced",
            detail: "Managed gateway profile was fenced while sign-in startup was in flight.",
          });
        }
        return yield* new OmpGatewaySignInError({
          reason: started.code === "port-in-use" ? "port-in-use" : "child-failed",
          detail:
            started.code === "port-in-use"
              ? OMP_GATEWAY_PROTOCOL.portInUseMessage
              : `Claude subscription sign-in failed (${started.code}).`,
        });
      }

      const completion = yield* Deferred.make<OmpGatewaySignInOutcome>();
      const flowRecord: ActiveSignInRecord = {
        flowId,
        profileId: input.presetId,
        ownerSessionId: input.ownerSessionId,
        childGeneration: child.childGeneration,
        mode: input.mode,
        expectedState: started.authorize.expectedState,
        flowScope,
        completion,
        cancelled: false,
        settled: false,
      };

      const installDecision = yield* stateLock.withPermit(
        Effect.gen(function* () {
          const fence = yield* readProfileFence(input.presetId);
          if (signInClaim.fenced || fence !== null) {
            return { ok: false as const, reason: "profile-fenced" as const };
          }
          if (activeSignIn !== null) {
            return { ok: false as const, reason: "sign-in-in-progress" as const };
          }
          if (maintenanceFence !== "open") {
            return {
              ok: false as const,
              reason:
                maintenanceFence === "drain-deferred"
                  ? ("drain-deferred" as const)
                  : ("runtime-changing" as const),
            };
          }
          if (runningChild !== child) {
            return { ok: false as const, reason: "runtime-changing" as const };
          }
          if (startingSignIn === signInClaim) {
            startingSignIn = null;
          }
          activeSignIn = flowRecord;
          return { ok: true as const };
        }),
      );

      if (!installDecision.ok) {
        const cancelResult = yield* child.process.cancelAuth(flowId).pipe(Effect.exit);
        if (Exit.isSuccess(cancelResult) && !cancelResult.value.cancelled) {
          yield* child.process.signOut().pipe(Effect.exit);
        }
        yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
        if (heldLease !== null && !heldLease.released) {
          if (Exit.isSuccess(cancelResult) && cancelResult.value.listenerClosed) {
            yield* releaseCallbackPortLease({ flowId, childGeneration: child.childGeneration });
          } else {
            yield* child.process.terminate;
            yield* child.process.exited.pipe(Effect.ignore);
            yield* releaseCallbackPortLease({ flowId, childGeneration: child.childGeneration });
          }
        }
        return yield* new OmpGatewaySignInError({ reason: installDecision.reason });
      }

      // Pump child auth events; port 54545 is released ONLY by explicit listener close or OS child exit.
      yield* started.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "callback-closed") {
              yield* releaseCallbackPortLease({
                flowId: event.flowId,
                childGeneration: child.childGeneration,
              });
              return;
            }
            if (event.type === "verifying") {
              if (!flowRecord.cancelled && !flowRecord.settled && input.onVerifying !== undefined) {
                yield* input.onVerifying.pipe(Effect.ignore);
              }
              return;
            }
            if (event.type === "completed") {
              yield* stateLock.withPermit(
                Effect.gen(function* () {
                  if (
                    flowRecord.cancelled ||
                    flowRecord.settled ||
                    runningChild !== child ||
                    activeSignIn !== flowRecord
                  ) {
                    return;
                  }
                  if (
                    event.account.state !== "signed-in" ||
                    event.account.lineageTag === null ||
                    event.account.credentialGeneration < 1
                  ) {
                    return;
                  }
                  const applied = yield* applyChildAccountSnapshot(
                    child,
                    event.account,
                    "auth.completed",
                  );
                  if (!applied) return;
                  flowRecord.settled = true;
                  activeSignIn = null;
                  yield* Deferred.succeed(flowRecord.completion, {
                    status: "completed",
                    account: event.account,
                  });
                }),
              );
              return;
            }
            if (event.type === "failed") {
              if (event.listenerClosed) {
                yield* releaseCallbackPortLease({
                  flowId: event.flowId,
                  childGeneration: child.childGeneration,
                });
              }
              if (flowRecord.settled) return;
              flowRecord.settled = true;
              if (activeSignIn === flowRecord) {
                activeSignIn = null;
              }
              yield* Deferred.succeed(flowRecord.completion, {
                status: "failed",
                code: event.code,
              });
            }
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            if (!flowRecord.settled) {
              flowRecord.settled = true;
              if (activeSignIn === flowRecord) {
                activeSignIn = null;
              }
              yield* Deferred.succeed(flowRecord.completion, {
                status: flowRecord.cancelled ? "cancelled" : "failed",
                ...(flowRecord.cancelled ? {} : { code: "profile-error" as const }),
              } as OmpGatewaySignInOutcome);
            }
            yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(ownerScope, { startImmediately: true }),
      );

      return {
        flowId,
        profileId: input.presetId,
        childGeneration: child.childGeneration,
        mode: input.mode,
        authorize: started.authorize,
        outcome: Deferred.await(completion),
      } satisfies OmpGatewayStartedSignIn;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (startingSignIn === signInClaim) {
            startingSignIn = null;
          }
        }),
      ),
    );
  });

  const submitManualCallback: OmpGatewaySignInShape["submitManualCallback"] = Effect.fn(
    "OmpGatewaySignIn.submitManualCallback",
  )(function* (input) {
    yield* requireEnabled();
    const resolved = yield* stateLock.withPermit(
      Effect.gen(function* () {
        const flow = activeSignIn;
        if (
          flow === null ||
          flow.settled ||
          flow.cancelled ||
          flow.flowId !== input.flowId ||
          flow.ownerSessionId !== input.ownerSessionId ||
          runningChild === null ||
          runningChild.childGeneration !== flow.childGeneration
        ) {
          return yield* new OmpGatewaySignInError({ reason: "stale-flow" });
        }
        return { flow, child: runningChild };
      }),
    );

    const parsed = parseManagedOAuthCallbackInput(input.input, resolved.flow.expectedState);
    if (!parsed.ok) {
      // Invalid URL/state keeps the active sign-in flow open so the user can retry.
      const message =
        parsed.reason === "invalid-target"
          ? `Callback URL must target ${OMP_GATEWAY_PROTOCOL.oauthRedirectUri}.`
          : parsed.reason === "state-mismatch"
            ? "The sign-in callback state does not match this flow."
            : parsed.reason === "empty"
              ? "Paste the final localhost callback URL or one-time code."
              : "Invalid sign-in callback URL or code.";
      return {
        accepted: false,
        reason: parsed.reason,
        message,
      } satisfies OmpGatewayManualCallbackResult;
    }

    const reply = yield* resolved.child.process
      .submitManualAuthInput({
        flowId: resolved.flow.flowId,
        code: parsed.code,
        state: parsed.state,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OmpGatewaySignInError({
              reason: "child-failed",
              detail: cause.message,
              cause,
            }),
        ),
      );
    if (!reply.accepted) {
      return {
        accepted: false,
        reason: reply.reason ?? "already-settled",
        message:
          reply.reason === "state-mismatch"
            ? "The sign-in callback state does not match this flow."
            : "This sign-in flow could not accept the code.",
      } satisfies OmpGatewayManualCallbackResult;
    }
    return { accepted: true } satisfies OmpGatewayManualCallbackResult;
  });

  // R-AUTH-6: honour cancel on auth.cancel_result { cancelled: false } by sending auth.sign_out;
  // report "cancelled" ONLY when cancel or sign-out is confirmed, otherwise publish live truth.
  const settleCancelledAuthFlow = Effect.fnUntraced(function* (input: {
    readonly flow: ActiveSignInRecord;
    readonly child: RunningChildRecord | null;
    readonly holdsStateLock: boolean;
  }): Effect.fn.Return<
    { readonly ok: true } | { readonly ok: false; readonly error: OmpGatewaySignInError }
  > {
    const { flow, child, holdsStateLock } = input;
    const withStateLock = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
      holdsStateLock ? eff : stateLock.withPermit(eff);

    if (child === null || child.childGeneration !== flow.childGeneration) {
      yield* releaseCallbackPortLease({
        flowId: flow.flowId,
        childGeneration: flow.childGeneration,
      });
      yield* Deferred.succeed(flow.completion, { status: "cancelled" });
      yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
      return { ok: true as const };
    }

    const cancelReply = yield* child.process.cancelAuth(flow.flowId).pipe(Effect.exit);
    if (Exit.isSuccess(cancelReply) && cancelReply.value.listenerClosed) {
      yield* releaseCallbackPortLease({
        flowId: flow.flowId,
        childGeneration: flow.childGeneration,
      });
    } else if (
      Exit.isFailure(cancelReply) &&
      heldCallbackPortLease !== null &&
      heldCallbackPortLease.flowId === flow.flowId
    ) {
      // Ensure the child exits before releasing port 54545 when cancelAuth fails/times out (R-AUTH-7).
      yield* child.process.terminate;
      yield* child.process.exited.pipe(Effect.ignore);
      yield* releaseCallbackPortLease({
        flowId: flow.flowId,
        childGeneration: flow.childGeneration,
      });
    }
    // If cancelReply succeeded with listenerClosed: false, keep heldCallbackPortLease held until
    // onCallbackClosed or child OS exit releases it (R-AUTH-7).

    if (Exit.isFailure(cancelReply)) {
      yield* Deferred.succeed(flow.completion, { status: "failed", code: "profile-error" });
      yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
      return {
        ok: false as const,
        error: new OmpGatewaySignInError({
          reason: "child-failed",
          detail: "Could not confirm sign-in cancellation.",
          cause: Cause.squash(cancelReply.cause),
        }),
      };
    }

    if (cancelReply.value.cancelled) {
      yield* Deferred.succeed(flow.completion, { status: "cancelled" });
      yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
      return { ok: true as const };
    }

    // Grant committed before cancel reached the child: send auth.sign_out and report cancelled
    // ONLY when auth.sign_out_result confirms signed-out.
    const signOutExit = yield* child.process.signOut().pipe(Effect.exit);
    if (Exit.isSuccess(signOutExit)) {
      yield* withStateLock(
        runningChild === child
          ? applyChildAccountSnapshot(child, signOutExit.value, "auth.sign_out_result").pipe(
              Effect.asVoid,
            )
          : publishAccountStatus({
              profileId: child.profileId,
              childGeneration: null,
              account: signOutExit.value,
            }),
      );
      yield* Deferred.succeed(flow.completion, { status: "cancelled" });
      yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
      return { ok: true as const };
    }

    // Sign-out could not be confirmed: reconcile and publish the truth (account remains signed in),
    // never reporting "cancelled" over a live or unconfirmed grant.
    const statusExit = yield* child.process.getStatus().pipe(Effect.exit);
    const currentStatus = yield* withStateLock(
      Effect.gen(function* () {
        const latest = Exit.isSuccess(statusExit)
          ? statusExit.value
          : yield* child.process.currentAccount;
        if (runningChild === child) {
          yield* applyChildAccountSnapshot(child, latest, "status.result");
        } else if (latest.state === "signed-in") {
          const fence = yield* readProfileFence(child.profileId).pipe(
            Effect.orElseSucceed(() => "sign-out-pending-cleanup" as const),
          );
          const blockedByFence =
            fence === "removing" ||
            fence === "remove-pending-cleanup" ||
            fence === "signing-out" ||
            fence === "sign-out-pending-cleanup";
          if (!blockedByFence && latest.credentialGeneration >= lastKnownCredentialGeneration) {
            yield* publishAccountStatus({
              profileId: child.profileId,
              childGeneration: null,
              account: {
                ...latest,
                refresherActive: false,
              },
            });
          }
        }
        return yield* SubscriptionRef.get(accountStatusRef);
      }),
    );

    if (currentStatus.account.state === "signed-in") {
      yield* Deferred.succeed(flow.completion, {
        status: "completed",
        account: currentStatus.account,
      });
    } else {
      yield* Deferred.succeed(flow.completion, {
        status: "failed",
        code: "profile-error",
      });
    }
    yield* Scope.close(flow.flowScope, Exit.void).pipe(Effect.ignore);
    return {
      ok: false as const,
      error: new OmpGatewaySignInError({
        reason: "cleanup-failed",
        detail:
          currentStatus.account.state === "signed-in"
            ? "Sign-in completed before cancel and sign-out could not be confirmed; the account remains signed in."
            : "Sign-in completed before cancel and sign-out could not be confirmed.",
        cause: Cause.squash(signOutExit.cause),
      }),
    };
  });

  const cancelSignIn: OmpGatewaySignInShape["cancelSignIn"] = Effect.fn(
    "OmpGatewaySignIn.cancelSignIn",
  )(function* (input) {
    yield* requireEnabled();
    const target = yield* stateLock.withPermit(
      Effect.gen(function* () {
        const flow = activeSignIn;
        if (
          flow === null ||
          flow.flowId !== input.flowId ||
          flow.ownerSessionId !== input.ownerSessionId
        ) {
          return yield* new OmpGatewaySignInError({ reason: "stale-flow" });
        }
        flow.cancelled = true;
        flow.settled = true;
        activeSignIn = null;
        cancellingSignIn = { flowId: flow.flowId, profileId: flow.profileId };
        if (runningChild !== null && runningChild.childGeneration === flow.childGeneration) {
          runningChild.process.discardAuthFlow(flow.flowId);
        }
        return { flow, child: runningChild };
      }),
    );

    const settled = yield* settleCancelledAuthFlow({
      flow: target.flow,
      child: target.child,
      holdsStateLock: false,
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (cancellingSignIn?.flowId === target.flow.flowId) {
            cancellingSignIn = null;
          }
        }),
      ),
    );
    if (!settled.ok) {
      return yield* settled.error;
    }
  });

  const cancelActiveFlowForLifecycle = Effect.fnUntraced(function* (presetId: string) {
    const flow = activeSignIn;
    if (flow === null || flow.profileId !== presetId) return;
    flow.cancelled = true;
    flow.settled = true;
    activeSignIn = null;
    if (runningChild !== null && runningChild.childGeneration === flow.childGeneration) {
      runningChild.process.discardAuthFlow(flow.flowId);
    }
    yield* settleCancelledAuthFlow({
      flow,
      child: runningChild,
      holdsStateLock: true,
    });
  });

  const removePathIgnoringNotFound = Effect.fnUntraced(function* (
    targetPath: string,
    removeOptions?: { readonly recursive?: boolean },
  ) {
    yield* fs.remove(targetPath, removeOptions).pipe(
      Effect.catch((cause) => {
        if (isPlatformError(cause) && cause.reason._tag === "NotFound") {
          return Effect.void;
        }
        return Effect.fail(
          new OmpGatewaySignInError({
            reason: "cleanup-failed",
            detail: `Could not remove private profile path '${path.basename(targetPath)}'.`,
            cause,
          }),
        );
      }),
    );
  });

  const deleteLocalProfileAuthFiles = Effect.fnUntraced(function* (profileDir: string) {
    const dirs = [profileDir, path.join(profileDir, "agent")];
    for (const dir of dirs) {
      for (const fileName of PRIVATE_AUTH_FILES) {
        yield* removePathIgnoringNotFound(path.join(dir, fileName));
      }
    }
  });

  const acquireLocalProfileLease = Effect.fnUntraced(function* (profileDir: string) {
    yield* acquireManagedGatewayProfileLease({ profileDir, env: hostEnv }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(
        (cause) =>
          new OmpGatewaySignInError({
            reason: "cleanup-failed",
            detail: cause.message,
            cause,
          }),
      ),
    );
  });

  const disableProfile: OmpGatewaySignInShape["disableProfile"] = Effect.fn(
    "OmpGatewaySignIn.disableProfile",
  )(function* (presetId) {
    yield* requireEnabled();
    yield* profileDirFor(presetId);
    yield* requireProfileStateStore();
    yield* stateLock.withPermit(
      Effect.gen(function* () {
        const existingFence = yield* readProfileFence(presetId);
        if (
          existingFence === "removing" ||
          existingFence === "remove-pending-cleanup" ||
          existingFence === "signing-out" ||
          existingFence === "sign-out-pending-cleanup"
        ) {
          return yield* new OmpGatewaySignInError({
            reason: "profile-fenced",
            detail: `Cannot disable profile while in state '${existingFence}'.`,
          });
        }
        // Persist the disabled admission fence BEFORE revoking grants, fencing in-flight starts, or stopping the child.
        yield* writeProfileFence(presetId, "disabled");
        fenceStartingClaimsForProfile(presetId, "disable");
        const flow = activeSignIn;
        yield* cancelActiveFlowForLifecycle(presetId);
        if (runningChild !== null && runningChild.profileId === presetId) {
          yield* retireRunningChild({
            child: runningChild,
            drainReason: "disable",
            revocationReason: "disabled",
            terminateOnDrainFailure: true,
          });
        }
        if (flow !== null && flow.profileId === presetId && runningChild === null) {
          yield* releaseCallbackPortLease({ flowId: flow.flowId });
        }
        if (activeProfileId === presetId) {
          activeProfileId = null;
        }
        const current = yield* SubscriptionRef.get(accountStatusRef);
        if (current.profileId === presetId) {
          yield* publishAccountStatus({
            profileId: presetId,
            childGeneration: null,
            account: {
              ...current.account,
              refresherActive: false,
            },
          });
        }
      }),
    );
  });

  const enableProfile: OmpGatewaySignInShape["enableProfile"] = Effect.fn(
    "OmpGatewaySignIn.enableProfile",
  )(function* (presetId) {
    yield* requireEnabled();
    yield* profileDirFor(presetId);
    yield* requireProfileStateStore();
    yield* stateLock.withPermit(
      Effect.gen(function* () {
        const existingFence = yield* readProfileFence(presetId);
        if (existingFence === null) return;
        if (existingFence !== "disabled") {
          return yield* new OmpGatewaySignInError({
            reason: "profile-fenced",
            detail: `Cannot re-enable profile while in state '${existingFence}'.`,
          });
        }
        yield* writeProfileFence(presetId, null);
      }),
    );
  });

  const signOutProfile: OmpGatewaySignInShape["signOutProfile"] = Effect.fn(
    "OmpGatewaySignIn.signOutProfile",
  )(function* (presetId) {
    yield* requireEnabled();
    const profileDir = yield* profileDirFor(presetId);
    yield* requireProfileStateStore();

    // Persist profile-bound admission fence BEFORE any revocation or credential mutation.
    const priorFence = yield* stateLock.withPermit(
      Effect.gen(function* () {
        const existingFence = yield* readProfileFence(presetId);
        if (existingFence === "removing" || existingFence === "remove-pending-cleanup") {
          return yield* new OmpGatewaySignInError({
            reason: "profile-fenced",
            detail: `Cannot sign out profile while in state '${existingFence}'.`,
          });
        }
        if (startingChild !== null && startingChild.profileId === presetId) {
          // Fence admission durably and mark the in-flight start so it aborts at commit;
          // return cleanup-pending (accepted, call again to finish) rather than busy or mutating
          // credentials concurrently with a spawning child.
          yield* writeProfileFence(presetId, "sign-out-pending-cleanup");
          fenceStartingClaimsForProfile(presetId, "disable");
          return yield* new OmpGatewaySignInError({
            reason: "cleanup-pending",
            detail:
              "Sign-out accepted and admission is fenced in 'sign-out-pending-cleanup' while the in-flight child start aborts. Retry sign-out to finish credential cleanup.",
          });
        }
        yield* writeProfileFence(presetId, "signing-out");
        fenceStartingClaimsForProfile(presetId, "disable");
        const flow = activeSignIn;
        yield* cancelActiveFlowForLifecycle(presetId);
        if (flow !== null && flow.profileId === presetId && runningChild === null) {
          yield* releaseCallbackPortLease({ flowId: flow.flowId });
        }
        if (runningChild !== null && runningChild.profileId === presetId) {
          const currentAccount = yield* runningChild.process.currentAccount;
          yield* emitGrantRevocation({
            profileId: presetId,
            childGeneration: runningChild.childGeneration,
            credentialGeneration: currentAccount.credentialGeneration,
            reason: "signed-out",
          });
        }
        return existingFence;
      }),
    );

    const inspection = yield* inspectRuntime();
    if (inspection.kind === "ready" && priorFence !== "sign-out-pending-cleanup") {
      const childExit = yield* ensureReadyChild(presetId, undefined, true).pipe(Effect.exit);
      if (Exit.isSuccess(childExit)) {
        // Pipe-layer auth.sign_out_result validation enforces state === "signed-out" and monotonic
        // credentialGeneration via validateAccountTransition before resolving signOut().
        const signedOutExit = yield* childExit.value.process.signOut().pipe(Effect.exit);
        if (Exit.isSuccess(signedOutExit)) {
          yield* stateLock.withPermit(
            Effect.gen(function* () {
              yield* writeProfileFence(presetId, priorFence === "disabled" ? "disabled" : null);
              yield* publishAccountStatus({
                profileId: presetId,
                childGeneration: childExit.value.childGeneration,
                account: signedOutExit.value,
              });
            }),
          );
          return signedOutExit.value;
        }
      }
    }

    // Runtime is missing/incompatible or child sign-out failed: persist pending-cleanup fence,
    // confirm child exit, acquire exclusive OS profile.lock lease, and propagate all cleanup errors.
    return yield* stateLock.withPermit(
      Effect.gen(function* () {
        yield* writeProfileFence(presetId, "sign-out-pending-cleanup");
        const flow = activeSignIn;
        yield* cancelActiveFlowForLifecycle(presetId);
        if (runningChild !== null && runningChild.profileId === presetId) {
          yield* retireRunningChild({
            child: runningChild,
            drainReason: "disable",
            revocationReason: "signed-out",
            terminateOnDrainFailure: true,
          });
        }
        if (flow !== null && flow.profileId === presetId && runningChild === null) {
          yield* releaseCallbackPortLease({ flowId: flow.flowId });
        }
        yield* ensureManagedGatewayChildGone({
          profileDir,
          ...(options.processInspector === undefined
            ? {}
            : { inspector: options.processInspector }),
          ...(options.deadlineFactory === undefined
            ? {}
            : { deadlineFactory: options.deadlineFactory }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError((cause) => mapRecoveryError("cleanup-failed", cause)),
        );
        const dirExists = yield* fs.exists(profileDir).pipe(Effect.orElseSucceed(() => false));
        if (dirExists) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* acquireLocalProfileLease(profileDir);
              yield* deleteLocalProfileAuthFiles(profileDir);
            }),
          );
        }
        yield* writeProfileFence(presetId, priorFence === "disabled" ? "disabled" : null);
        const nextGeneration = lastKnownCredentialGeneration + 1;
        const signedOut: OmpGatewayAccountSnapshot = {
          ...SIGNED_OUT_ACCOUNT,
          credentialGeneration: nextGeneration,
        };
        yield* publishAccountStatus({
          profileId: presetId,
          childGeneration: null,
          account: signedOut,
        });
        return signedOut;
      }),
    );
  });

  const removeProfile: OmpGatewaySignInShape["removeProfile"] = Effect.fn(
    "OmpGatewaySignIn.removeProfile",
  )(function* (presetId) {
    yield* requireEnabled();
    const profileDir = yield* profileDirFor(presetId);
    yield* requireProfileStateStore();
    yield* stateLock.withPermit(
      Effect.gen(function* () {
        // Persist remove-pending-cleanup BEFORE revoking grants or touching disk so any failure
        // leaves a retryable fenced state that survives server restart.
        yield* writeProfileFence(presetId, "remove-pending-cleanup");
        fenceStartingClaimsForProfile(presetId, "remove");
        if (startingChild !== null && startingChild.profileId === presetId) {
          return yield* new OmpGatewaySignInError({
            reason: "cleanup-pending",
            detail:
              "Removal accepted and admission is fenced in 'remove-pending-cleanup' while the in-flight child start aborts. Retry removal to finish profile deletion.",
          });
        }
        const flow = activeSignIn;
        yield* cancelActiveFlowForLifecycle(presetId);
        if (runningChild !== null && runningChild.profileId === presetId) {
          yield* retireRunningChild({
            child: runningChild,
            drainReason: "remove",
            revocationReason: "removed",
            terminateOnDrainFailure: true,
          });
        }
        if (flow !== null && flow.profileId === presetId && runningChild === null) {
          yield* releaseCallbackPortLease({ flowId: flow.flowId });
        }
        yield* ensureManagedGatewayChildGone({
          profileDir,
          ...(options.processInspector === undefined
            ? {}
            : { inspector: options.processInspector }),
          ...(options.deadlineFactory === undefined
            ? {}
            : { deadlineFactory: options.deadlineFactory }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError((cause) => mapRecoveryError("cleanup-failed", cause)),
        );
        const dirExists = yield* fs.exists(profileDir).pipe(Effect.orElseSucceed(() => false));
        if (dirExists) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* acquireLocalProfileLease(profileDir);
              yield* deleteLocalProfileAuthFiles(profileDir);
            }),
          );
          yield* removePathIgnoringNotFound(profileDir, { recursive: true });
        }
        yield* writeProfileFence(presetId, null);
        if (activeProfileId === presetId) {
          activeProfileId = null;
        }
        const nextGeneration = lastKnownCredentialGeneration + 1;
        yield* publishAccountStatus({
          profileId: null,
          childGeneration: null,
          account: {
            ...SIGNED_OUT_ACCOUNT,
            credentialGeneration: nextGeneration,
          },
        });
      }),
    );
  });

  const withRuntimeMaintenance: OmpGatewaySignInShape["withRuntimeMaintenance"] = Effect.fn(
    "OmpGatewaySignIn.withRuntimeMaintenance",
  )(function* (input) {
    const sharedWithOmpInstance = input.sharedWithOmpInstance ?? false;
    if (!enabled && !input.allowWhenDisabled) {
      return yield* new OmpGatewaySignInError({ reason: "feature-disabled" });
    }

    // Fast path for ordinary OMP updates when Part B is disabled and no managed child exists.
    if (!enabled && input.allowWhenDisabled) {
      const value = yield* input.run;
      const status = yield* publishRuntimeStatus(sharedWithOmpInstance, true);
      return { value, status };
    }

    const childToDrain = yield* stateLock.withPermit(
      Effect.gen(function* () {
        if (input.expectedRevision !== undefined && input.expectedRevision !== runtimeRevision) {
          return yield* new OmpGatewaySignInError({ reason: "stale-revision" });
        }
        if (input.expectedReceiptIdentity !== undefined) {
          const preInspection = yield* inspectRuntime();
          if (preInspection.receiptIdentity !== input.expectedReceiptIdentity) {
            return yield* new OmpGatewaySignInError({ reason: "stale-revision" });
          }
        }
        if (maintenanceFence === "drain-deferred") {
          return yield* new OmpGatewaySignInError({ reason: "drain-deferred" });
        }
        if (maintenanceFence === "changing") {
          return yield* new OmpGatewaySignInError({ reason: "busy" });
        }
        if (yield* isBusyNow()) {
          return yield* new OmpGatewaySignInError({ reason: "busy" });
        }
        maintenanceFence = "changing";
        yield* publishRuntimeStatus(sharedWithOmpInstance, true);
        return runningChild;
      }),
    );

    let fenceReconciled = false;
    const reconcileFence = Effect.fnUntraced(function* () {
      if (fenceReconciled) return;
      fenceReconciled = true;
      yield* stateLock
        .withPermit(
          Effect.gen(function* () {
            if (childToDrain !== null && runningChild === childToDrain) {
              maintenanceFence = "drain-deferred";
              deferredChildGeneration = childToDrain.childGeneration;
            } else if (maintenanceFence === "changing") {
              maintenanceFence = "open";
              deferredChildGeneration = null;
            }
            yield* publishRuntimeStatus(sharedWithOmpInstance, true);
          }),
        )
        .pipe(Effect.uninterruptible);
    });

    return yield* Effect.gen(function* () {
      if (childToDrain !== null) {
        const retired = yield* retireRunningChild({
          child: childToDrain,
          drainReason: "maintenance",
          revocationReason: "maintenance",
          terminateOnDrainFailure: false,
        });
        if (!retired.ok) {
          // Any unclean drain outcome refuses activation and keeps admission fenced until the child exits
          // and the active receipt is reconciled.
          yield* reconcileFence();
          return yield* new OmpGatewaySignInError({ reason: retired.reason });
        }
      }

      const value = yield* ensureAllManagedGatewayChildrenGone({
        stateDir: config.stateDir,
        ...(options.processInspector === undefined ? {} : { inspector: options.processInspector }),
        ...(options.deadlineFactory === undefined
          ? {}
          : { deadlineFactory: options.deadlineFactory }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          mapRecoveryError(
            cause.reason === "owner-alive" ? "profile-conflict" : "child-failed",
            cause,
          ),
        ),
        Effect.andThen(input.run),
      );

      const updatedStatus = yield* stateLock
        .withPermit(
          Effect.gen(function* () {
            fenceReconciled = true;
            if (maintenanceFence === "changing") {
              maintenanceFence = "open";
              deferredChildGeneration = null;
            }
            return yield* publishRuntimeStatus(sharedWithOmpInstance, true);
          }),
        )
        .pipe(Effect.uninterruptible);

      return { value, status: updatedStatus };
    }).pipe(Effect.onExit(() => reconcileFence().pipe(Effect.ignore)));
  });

  const makeAuthController: OmpGatewaySignInShape["makeAuthController"] = Effect.fn(
    "OmpGatewaySignIn.makeAuthController",
  )(function* (input) {
    const method: ProviderAuthMethod = {
      id: MANAGED_OAUTH_METHOD_ID,
      name: "Claude subscription (Experimental)",
      description: "Sign in to Claude through the private WS OMP runtime.",
      type: "agent",
    };
    const toSetupError = (operation: string, error: OmpGatewaySignInError) =>
      new ProviderSetupError({
        instanceId: input.instanceId,
        operation,
        detail: error.message,
      });

    return yield* ProviderAuthFlow.make({
      instanceId: input.instanceId,
      credentialBinding: {
        owner: "t3",
        key: `model-gateway-claude-omp:${input.presetId}`,
      },
      methods: Effect.succeed([method]),
      defaultMethodId: MANAGED_OAUTH_METHOD_ID,
      timeoutMs: options.authTimeoutMs ?? OMP_GATEWAY_PROTOCOL.interactiveAuthDeadlineMs,
      authenticate: Effect.fn("OmpGatewaySignIn.authenticate")(function* (_methodId, context) {
        const mode = context.callbackMode === "client" ? "manual-only" : "local-callback";
        const ownerSessionId = `flow:${context.flowId}`;
        const started = yield* startSignIn({
          presetId: input.presetId,
          ownerSessionId,
          mode,
          flowId: context.flowId,
          onVerifying: context.verifying,
        }).pipe(Effect.mapError((error) => toSetupError("start", error)));

        yield* Effect.addFinalizer(() =>
          cancelSignIn({ flowId: started.flowId, ownerSessionId }).pipe(Effect.ignore),
        );

        yield* context.setInteraction(
          {
            id: started.flowId,
            type: "browser",
            url: started.authorize.authorizationUrl,
            requiresConsent: false,
            acceptsCallback: true,
          },
          undefined,
          (callbackUrl) =>
            submitManualCallback({
              flowId: started.flowId,
              ownerSessionId,
              input: callbackUrl,
            }).pipe(
              Effect.mapError((error) => toSetupError("complete", error)),
              Effect.flatMap((result) =>
                result.accepted
                  ? Effect.void
                  : Effect.fail(
                      new ProviderSetupError({
                        instanceId: input.instanceId,
                        operation: "complete",
                        detail: result.message,
                      }),
                    ),
              ),
            ),
        );

        const outcome = yield* started.outcome;
        if (outcome.status === "completed") {
          return;
        }
        if (outcome.status === "cancelled") {
          return yield* new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "cancel",
            detail: "Sign-in was cancelled.",
          });
        }
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "start",
          detail:
            outcome.code === "port-in-use"
              ? OMP_GATEWAY_PROTOCOL.portInUseMessage
              : `Sign-in failed (${outcome.code}).`,
        });
      }),
      logout: signOutProfile(input.presetId).pipe(
        Effect.mapError((error) => toSetupError("logout", error)),
        Effect.as("Signed out."),
      ),
    });
  });

  const getRuntimeStatus: OmpGatewaySignInShape["getRuntimeStatus"] = Effect.fn(
    "OmpGatewaySignIn.getRuntimeStatus",
  )(function* (statusOptions) {
    const inspection = yield* inspectRuntime();
    return yield* computeRuntimeStatus(inspection, statusOptions?.sharedWithOmpInstance ?? false);
  });

  return OmpGatewaySignIn.of({
    isEnabled: enabled,
    profileDirFor,
    getRuntimeStatus,
    getAccountStatus: SubscriptionRef.get(accountStatusRef),
    runtimeStatusChanges: Stream.fromPubSub(runtimeStatusPubSub),
    accountUpdates: Stream.fromPubSub(accountStatusPubSub),
    grantRevocations: Stream.fromPubSub(grantRevocationsPubSub),
    withManagedRun,
    openExchange,
    startSignIn,
    submitManualCallback,
    cancelSignIn,
    disableProfile,
    enableProfile,
    signOutProfile,
    removeProfile,
    withRuntimeMaintenance,
    makeAuthController,
  });
});

export const layerWith = (options: OmpGatewaySignInOptions = {}) =>
  Layer.effect(OmpGatewaySignIn, make(options));

/** Production default: Part B remains disabled until C4 qualification enables it (Addendum P2-1). */
export const layer = layerWith({ enabled: false });
