import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  recordManagedGatewayChild,
  type ManagedGatewayProcessInspector,
} from "./gatewayProcessIdentity.ts";
import {
  OMP_GATEWAY_PROTOCOL,
  buildManagedOmpGatewayArgs,
  decodeGatewayChildFrame,
  encodeGatewayParentFrame,
  validateAccountTransition,
  validateManagedOAuthAuthorizeUrl,
  type OmpGatewayAccountSnapshot,
  type OmpGatewayAccountTransitionSource,
  type OmpGatewayAuthFailureCode,
  type OmpGatewayCancelReason,
  type OmpGatewayChildFrame,
  type OmpGatewayDrainReason,
  type OmpGatewayExchangeErrorCode,
  type OmpGatewayParentFrame,
  type OmpGatewayTerminalOutcome,
} from "./gatewayProtocol.ts";

const STARTUP_TIMEOUT_MS = 15_000;
const CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;
const TERMINATION_GRACE_MS = 1_000;

export type OmpGatewayDeadlineKind =
  | "startup"
  | "control"
  | "drain"
  | "header"
  | "idle"
  | "cancel-terminal"
  | "terminate-grace";

export type OmpGatewayDeadlineFactory = (
  kind: OmpGatewayDeadlineKind,
  ms: number,
) => Effect.Effect<void> | undefined;

const ALLOWED_HOST_ENV_KEYS: ReadonlyArray<string> = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
];
const ALLOWED_WIN32_ENV_KEYS: ReadonlyArray<string> = [
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
];

export class OmpGatewayProcessError extends Schema.TaggedError<
  OmpGatewayProcessError,
  { readonly brand: unique symbol }
>()("OmpGatewayProcessError", {
  reason: Schema.Literals([
    "spawn-failed",
    "handshake-timeout",
    "incompatible-protocol",
    "incompatible-profile-format",
    "incompatible-provenance",
    "profile-lease-held",
    "profile-corrupt",
    "protocol-violation",
    "channel-closed",
    "request-timeout",
    "control-limit-reached",
    "exchange-limit-reached",
    "request-too-large",
    "drain-timeout",
    "drain-failed",
    "child-exited",
  ]),
  exitCode: Schema.optionalKey(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "incompatible-protocol":
      case "incompatible-provenance":
        return OMP_GATEWAY_PROTOCOL.incompatibleRuntimeMessage;
      case "incompatible-profile-format":
        return "The managed Claude gateway profile format is incompatible with this WS OMP runtime.";
      case "profile-lease-held":
        return "Another managed gateway process holds the private Claude profile lease.";
      case "profile-corrupt":
        return "The private Claude profile database could not be opened.";
      case "handshake-timeout":
        return "The managed WS OMP gateway did not complete its startup handshake in time.";
      case "protocol-violation":
        return "The managed WS OMP gateway sent an invalid pipe frame.";
      case "control-limit-reached":
        return "Too many concurrent managed gateway control requests are pending.";
      case "exchange-limit-reached":
        return "Too many concurrent managed gateway exchanges are active.";
      case "request-too-large":
        return "The managed gateway request exceeds the pipe size limit.";
      case "drain-timeout":
        return "The managed WS OMP gateway did not finish draining before the maintenance deadline.";
      case "drain-failed":
        return "The managed WS OMP gateway did not confirm store close and lease release.";
      case "request-timeout":
        return "The managed WS OMP gateway control request timed out.";
      case "channel-closed":
      case "child-exited":
        return "The managed WS OMP gateway child is no longer running.";
      case "spawn-failed":
        return "Could not start the managed WS OMP gateway child.";
    }
  }
}

export class OmpGatewayExchangeError extends Schema.TaggedError<
  OmpGatewayExchangeError,
  { readonly brand: unique symbol }
>()("OmpGatewayExchangeError", {
  exchangeId: Schema.String,
  phase: Schema.Literals(["pre-headers", "streaming"]),
  code: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  retryAfterSeconds: Schema.optionalKey(Schema.Int),
}) {
  override get message(): string {
    return `Managed gateway exchange failed (${this.code}).`;
  }
}

export interface OmpGatewayExpectedProvenance {
  readonly runtimeVersion: string;
  readonly ompCommit: string;
  readonly t3Commit: string;
}

export interface OmpGatewayReadyInfo {
  readonly childGeneration: number;
  readonly profileId: string;
  readonly runtimeVersion: string;
  readonly ompCommit: string;
  readonly t3Commit: string;
  readonly allowedModels: ReadonlyArray<typeof OMP_GATEWAY_PROTOCOL.targetModel>;
  readonly account: OmpGatewayAccountSnapshot;
}

export interface OmpGatewayAuthAuthorizeInfo {
  readonly flowId: string;
  readonly authorizationUrl: string;
  readonly expectedState: string;
  readonly redirectUri: typeof OMP_GATEWAY_PROTOCOL.oauthRedirectUri;
  readonly listenerBound: boolean;
  readonly expiresAt: string;
}

export type OmpGatewayAuthFlowEvent =
  | { readonly type: "callback-closed"; readonly flowId: string; readonly port: 54545 }
  | { readonly type: "verifying"; readonly flowId: string }
  | {
      readonly type: "completed";
      readonly flowId: string;
      readonly account: OmpGatewayAccountSnapshot;
    }
  | {
      readonly type: "failed";
      readonly flowId: string;
      readonly code: OmpGatewayAuthFailureCode;
      readonly listenerClosed: boolean;
    };

export interface OmpGatewayExchangeRequest {
  readonly exchangeId: string;
  readonly credentialGeneration: number;
  readonly lineageTag: string;
  readonly stream: boolean;
  readonly body: Schema.JsonObject;
  readonly initialCredits?: number;
  readonly headerDeadlineMs?: number;
  readonly idleDeadlineMs?: number;
}

export interface OmpGatewayExchangeHeaders {
  readonly status: 200;
  readonly contentType: "application/json" | "text/event-stream";
  readonly attestedModel: typeof OMP_GATEWAY_PROTOCOL.targetModel;
  readonly credentialGeneration: number;
}

export type OmpGatewaySseStreamItem =
  | {
      readonly kind: "sse";
      readonly seq: number;
      readonly event: string;
      readonly data: Schema.JsonObject;
    }
  | {
      readonly kind: "end";
      readonly attestedModel: typeof OMP_GATEWAY_PROTOCOL.targetModel;
      readonly terminal: OmpGatewayTerminalOutcome;
    };

export type OmpGatewayExchangeReply =
  | {
      readonly kind: "json";
      readonly headers: OmpGatewayExchangeHeaders;
      readonly body: Schema.JsonObject;
      readonly terminal: OmpGatewayTerminalOutcome;
    }
  | {
      readonly kind: "sse";
      readonly headers: OmpGatewayExchangeHeaders;
      readonly stream: Stream.Stream<
        OmpGatewaySseStreamItem,
        OmpGatewayProcessError | OmpGatewayExchangeError
      >;
    };

export interface OmpGatewayDrainResult {
  readonly refreshPersisted: boolean;
  readonly storeClosed: boolean;
  readonly leaseReleased: boolean;
  readonly exitCode: number;
}

export interface OmpGatewayProcessSpawnOptions {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly profileId: string;
  readonly profileDir: string;
  readonly childGeneration: number;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly extraEnv?: NodeJS.ProcessEnv;
  readonly expectedProvenance?: OmpGatewayExpectedProvenance;
  readonly startupTimeoutMs?: number;
  readonly controlTimeoutMs?: number;
  readonly cancelTerminalDeadlineMs?: number;
  readonly deadlineFactory?: OmpGatewayDeadlineFactory;
  readonly processInspector?: ManagedGatewayProcessInspector;
  readonly onCallbackClosed?: (event: {
    readonly flowId: string;
    readonly port: 54545;
  }) => Effect.Effect<void>;
}

export type OmpGatewayAuthStartResult =
  | {
      readonly ok: true;
      readonly authorize: OmpGatewayAuthAuthorizeInfo;
      readonly events: Stream.Stream<OmpGatewayAuthFlowEvent, OmpGatewayProcessError>;
    }
  | {
      readonly ok: false;
      readonly flowId: string;
      readonly code: OmpGatewayAuthFailureCode;
      readonly listenerClosed: boolean;
    };

export interface OmpGatewayProcess {
  readonly childGeneration: number;
  readonly profileId: string;
  readonly ready: OmpGatewayReadyInfo;
  readonly currentAccount: Effect.Effect<OmpGatewayAccountSnapshot>;
  readonly accountUpdates: Stream.Stream<OmpGatewayAccountSnapshot>;
  readonly callbackClosedEvents: Stream.Stream<{ readonly flowId: string; readonly port: 54545 }>;
  readonly activeExchangeCount: Effect.Effect<number>;
  readonly hasActiveAuthFlow: Effect.Effect<boolean>;
  readonly getStatus: (
    timeoutMs?: number,
  ) => Effect.Effect<OmpGatewayAccountSnapshot, OmpGatewayProcessError>;
  readonly startAuth: (input: {
    readonly flowId: string;
    readonly mode: "local-callback" | "manual-only";
    readonly timeoutMs?: number;
  }) => Effect.Effect<OmpGatewayAuthStartResult, OmpGatewayProcessError, Scope.Scope>;
  readonly submitManualAuthInput: (input: {
    readonly flowId: string;
    readonly code: string;
    readonly state: string | null;
  }) => Effect.Effect<
    {
      readonly accepted: boolean;
      readonly reason?: "flow-not-found" | "already-settled" | "invalid-code" | "state-mismatch";
    },
    OmpGatewayProcessError
  >;
  readonly cancelAuth: (
    flowId: string,
  ) => Effect.Effect<
    { readonly cancelled: boolean; readonly listenerClosed: boolean },
    OmpGatewayProcessError
  >;
  /** Synchronously invalidates an active auth flow before sending auth.cancel so late completions never publish. */
  readonly discardAuthFlow: (flowId: string) => void;
  readonly signOut: () => Effect.Effect<OmpGatewayAccountSnapshot, OmpGatewayProcessError>;
  readonly openExchange: (
    input: OmpGatewayExchangeRequest,
  ) => Effect.Effect<
    OmpGatewayExchangeReply,
    OmpGatewayProcessError | OmpGatewayExchangeError,
    Scope.Scope
  >;
  readonly drain: (
    reason: OmpGatewayDrainReason,
    timeoutMs?: number,
  ) => Effect.Effect<OmpGatewayDrainResult, OmpGatewayProcessError>;
  readonly exited: Effect.Effect<number, OmpGatewayProcessError>;
  readonly terminate: Effect.Effect<void>;
}

export function buildManagedOmpGatewayEnv(input: {
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly profileDir: string;
  readonly platform: NodeJS.Platform;
  readonly extraEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const allowedKeys =
    input.platform === "win32"
      ? [...ALLOWED_HOST_ENV_KEYS, ...ALLOWED_WIN32_ENV_KEYS]
      : ALLOWED_HOST_ENV_KEYS;
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    const value = input.hostEnv[key];
    if (value !== undefined) env[key] = value;
  }
  const join = (subpath: string) =>
    `${input.profileDir.replace(/[\\/]+$/, "")}${input.platform === "win32" ? "\\" : "/"}${subpath}`;
  env.HOME = join("home");
  env.TMPDIR = join("tmp");
  env.TEMP = join("tmp");
  env.TMP = join("tmp");
  env.XDG_CONFIG_HOME = join("xdg-config");
  env.XDG_DATA_HOME = join("xdg-data");
  env.XDG_CACHE_HOME = join("xdg-cache");
  env.XDG_STATE_HOME = join("xdg-state");
  env.PI_CODING_AGENT_DIR = join("agent");
  env.OMP_DAEMON_DIR = join("daemon");
  env.CI = "true";
  env.PI_NO_TITLE = "1";
  if (input.extraEnv) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      if (value !== undefined) env[key] = value;
    }
  }
  return env;
}

type ByteLineFrame =
  | { readonly kind: "line"; readonly bytes: Uint8Array }
  | { readonly kind: "oversized"; readonly bytes: number };

function makeByteLineFramer(maxFrameBytes: number) {
  let buffered: Uint8Array = new Uint8Array(0);
  return {
    push(chunk: Uint8Array): ReadonlyArray<ByteLineFrame> {
      const results: Array<ByteLineFrame> = [];
      let start = 0;
      while (start < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline < 0) {
          const remaining = chunk.subarray(start);
          const nextLength = buffered.byteLength + remaining.byteLength;
          if (nextLength > maxFrameBytes) {
            buffered = new Uint8Array(0);
            results.push({ kind: "oversized", bytes: nextLength });
            return results;
          }
          const combined = new Uint8Array(nextLength);
          combined.set(buffered, 0);
          combined.set(remaining, buffered.byteLength);
          buffered = combined;
          break;
        }
        const piece = chunk.subarray(start, newline);
        const total = buffered.byteLength + piece.byteLength;
        if (total > maxFrameBytes) {
          buffered = new Uint8Array(0);
          results.push({ kind: "oversized", bytes: total });
          return results;
        }
        let line: Uint8Array;
        if (buffered.byteLength === 0) {
          line = piece;
        } else {
          line = new Uint8Array(total);
          line.set(buffered, 0);
          line.set(piece, buffered.byteLength);
          buffered = new Uint8Array(0);
        }
        results.push({ kind: "line", bytes: line });
        start = newline + 1;
      }
      return results;
    },
    hasTrailingBytes(): boolean {
      return buffered.byteLength > 0;
    },
  };
}

interface PendingControlRequest {
  readonly expectedType:
    | "status.result"
    | "auth.authorize"
    | "auth.manual_input_result"
    | "auth.cancel_result"
    | "auth.sign_out_result"
    | "drain.ack";
  readonly flowId?: string;
  readonly deferred: Deferred.Deferred<OmpGatewayChildFrame, OmpGatewayProcessError>;
}

type InternalExchangeQueueItem =
  | {
      readonly kind: "sse";
      readonly frame: Extract<OmpGatewayChildFrame, { type: "exchange.sse" }>;
    }
  | {
      readonly kind: "end";
      readonly frame: Extract<OmpGatewayChildFrame, { type: "exchange.end" }>;
    }
  | {
      readonly kind: "error";
      readonly frame: Extract<OmpGatewayChildFrame, { type: "exchange.error" }>;
    };

interface ActiveExchangeState {
  readonly exchangeId: string;
  readonly credentialGeneration: number;
  readonly initialCredits: number;
  readonly expectedStream: boolean;
  readonly headersDeferred: Deferred.Deferred<
    OmpGatewayExchangeHeaders,
    OmpGatewayProcessError | OmpGatewayExchangeError
  >;
  readonly jsonDeferred: Deferred.Deferred<
    Extract<OmpGatewayChildFrame, { type: "exchange.json" }>,
    OmpGatewayProcessError | OmpGatewayExchangeError
  >;
  readonly sseQueue: Queue.Queue<
    InternalExchangeQueueItem,
    OmpGatewayProcessError | OmpGatewayExchangeError | Cause.Done
  >;
  headersReceived: boolean;
  contentType: "application/json" | "text/event-stream" | undefined;
  expectedSeq: number;
  remainingCredits: number;
  cumulativeBytes: number;
  idleGeneration: number;
  idleWake: Deferred.Deferred<void>;
  settled: boolean;
}

interface ActiveAuthFlowState {
  readonly flowId: string;
  readonly mode: "local-callback" | "manual-only";
  readonly startCredentialGeneration: number;
  readonly events: Queue.Queue<OmpGatewayAuthFlowEvent, OmpGatewayProcessError | Cause.Done>;
  authorized: boolean;
  verifyingReceived: boolean;
  cancelled: boolean;
  settled: boolean;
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

const withDeadline = <A, E, R, E2, R2>(
  effect: Effect.Effect<A, E, R>,
  deadline: Effect.Effect<void>,
  onTimeout: () => Effect.Effect<never, E2, R2>,
): Effect.Effect<A, E | E2, R | R2> =>
  Effect.raceFirst(
    Effect.map(effect, (value) => ({ _tag: "ok" as const, value })),
    Effect.as(deadline, { _tag: "timeout" as const }),
  ).pipe(
    Effect.flatMap((outcome) =>
      outcome._tag === "ok" ? Effect.succeed(outcome.value) : onTimeout(),
    ),
  );

function mapStartupErrorCode(
  code: Extract<OmpGatewayChildFrame, { type: "startup_error" }>["code"],
): OmpGatewayProcessError["reason"] {
  switch (code) {
    case "unsupported-protocol-version":
      return "incompatible-protocol";
    case "unsupported-profile-format":
      return "incompatible-profile-format";
    case "profile-lease-held":
      return "profile-lease-held";
    case "profile-corrupt":
      return "profile-corrupt";
    case "startup-failed":
      return "spawn-failed";
  }
}

export const spawnManagedOmpGatewayProcess = Effect.fn("OmpGatewayProcess.spawn")(function* (
  options: OmpGatewayProcessSpawnOptions,
): Effect.fn.Return<
  OmpGatewayProcess,
  OmpGatewayProcessError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const profileSubdirs = [
    options.profileDir,
    path.join(options.profileDir, "home"),
    path.join(options.profileDir, "tmp"),
    path.join(options.profileDir, "xdg-config"),
    path.join(options.profileDir, "xdg-data"),
    path.join(options.profileDir, "xdg-cache"),
    path.join(options.profileDir, "xdg-state"),
    path.join(options.profileDir, "agent"),
    path.join(options.profileDir, "daemon"),
  ];
  for (const directory of profileSubdirs) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError((cause) => new OmpGatewayProcessError({ reason: "spawn-failed", cause })),
      );
  }

  const childEnv = buildManagedOmpGatewayEnv({
    hostEnv: options.hostEnv,
    profileDir: options.profileDir,
    platform,
    ...(options.extraEnv === undefined ? {} : { extraEnv: options.extraEnv }),
  });
  const cliArgs = options.args ?? buildManagedOmpGatewayArgs(options.profileDir);
  const spawnCommand = yield* resolveSpawnCommand(options.command, [...cliArgs], {
    env: childEnv,
  }).pipe(
    Effect.mapError((cause) => new OmpGatewayProcessError({ reason: "spawn-failed", cause })),
  );

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: options.profileDir,
        env: childEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        stdin: { stream: "pipe", endOnDone: true },
      }),
    )
    .pipe(
      Effect.mapError((cause) => new OmpGatewayProcessError({ reason: "spawn-failed", cause })),
    );

  let childExited = false;
  let draining = false;
  let drainAckReceived = false;
  let cleanDrainAckReceived = false;
  let readyReceived = false;
  let stdoutViolated = false;
  let stderrBytes = 0;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") process.kill(Number(child.pid), signal);
      else signalProcessGroup(Number(child.pid), signal);
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make("taskkill", ["/PID", String(child.pid), "/T", "/F"]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const exitDeferred = yield* Deferred.make<number, OmpGatewayProcessError>();
  const stdoutDone = yield* Deferred.make<void>();
  const awaitDeadline = (kind: OmpGatewayDeadlineKind, ms: number): Effect.Effect<void> =>
    options.deadlineFactory?.(kind, ms) ?? Effect.sleep(Duration.millis(ms));

  const isChildRunning = child.isRunning.pipe(Effect.orElseSucceed(() => false));

  const terminateAndReap = Effect.gen(function* () {
    if (platform === "win32") {
      yield* terminateWindowsTree;
      return;
    }
    if (!(yield* isChildRunning)) return;
    // child.kill without forceKillAfter sends SIGTERM and awaits Node's real exitSignal event.
    const exitedInGrace = yield* Effect.raceFirst(
      child.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore, Effect.as(true)),
      awaitDeadline("terminate-grace", TERMINATION_GRACE_MS).pipe(Effect.as(false)),
    );
    if (!exitedInGrace && (yield* isChildRunning)) {
      killProcessGroup("SIGKILL");
      yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
    }
  });

  // Record exact child OS identity (pid + pgid + startIdentity) crash-safely BEFORE sending hello.
  let removePidRecord: Effect.Effect<void> = Effect.void;
  if (platform === "linux" || platform === "darwin" || options.processInspector !== undefined) {
    const recorded = yield* recordManagedGatewayChild({
      profileDir: options.profileDir,
      profileId: options.profileId,
      childGeneration: options.childGeneration,
      pid: Number(child.pid),
      ...(options.processInspector === undefined ? {} : { inspector: options.processInspector }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.result,
    );
    if (Result.isFailure(recorded)) {
      if (yield* isChildRunning) {
        yield* terminateAndReap.pipe(Effect.ignore, Effect.uninterruptible);
        return yield* new OmpGatewayProcessError({
          reason: "spawn-failed",
          cause: recorded.failure,
        });
      }
    } else {
      removePidRecord = recorded.success.removeIfMatching;
    }
  }

  const terminateProcess = terminateAndReap.pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        if (!(yield* isChildRunning)) {
          childExited = true;
          yield* removePidRecord;
        }
      }).pipe(Effect.ignore),
    ),
  );

  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));

  const outgoing = yield* Queue.bounded<Uint8Array, OmpGatewayProcessError | Cause.Done>(
    OMP_GATEWAY_PROTOCOL.maxQueuedOutboundFrames,
  );
  const transportDown = yield* Deferred.make<never, OmpGatewayProcessError>();
  const readyDeferred = yield* Deferred.make<OmpGatewayReadyInfo, OmpGatewayProcessError>();
  const accountUpdatesPubSub = yield* PubSub.sliding<OmpGatewayAccountSnapshot>(64);
  const callbackClosedPubSub = yield* PubSub.sliding<{
    readonly flowId: string;
    readonly port: 54545;
  }>(64);
  const currentAccountRef = yield* SubscriptionRef.make<OmpGatewayAccountSnapshot>({
    credentialGeneration: 0,
    state: "signed-out",
    accountLabel: null,
    lineageTag: null,
    authorizedAt: null,
    estimatedExpiresAt: null,
    invalidatedReason: null,
    refresherActive: false,
  });

  const pendingControls = new Map<string, PendingControlRequest>();
  const activeExchanges = new Map<string, ActiveExchangeState>();
  const usedExchangeIds = new Set<string>();
  const cancelledExchanges = new Map<string, Deferred.Deferred<void>>();
  const activeAuthFlows = new Map<string, ActiveAuthFlowState>();
  const flowModes = new Map<string, "local-callback" | "manual-only">();
  const authorizedFlowIds = new Set<string>();
  const callbackClosedFlowIds = new Set<string>();
  const usedAuthFlowIds = new Set<string>();
  const cancelledAuthFlowIds = new Set<string>();
  const completedAuthFlowIds = new Set<string>();
  const nextRequestSeqRef = yield* Ref.make(0);
  let lastPublishedAccount: OmpGatewayAccountSnapshot | null = null;

  const notifyIdleWatchdog = (exchange: ActiveExchangeState): void => {
    exchange.idleGeneration += 1;
    const prev = exchange.idleWake;
    exchange.idleWake = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(prev, Exit.void);
  };

  const publishAccount = Effect.fnUntraced(function* (account: OmpGatewayAccountSnapshot) {
    lastPublishedAccount = account;
    yield* SubscriptionRef.set(currentAccountRef, account);
    yield* PubSub.publish(accountUpdatesPubSub, account);
  });

  const discardAuthFlow = (flowId: string): void => {
    const flow = activeAuthFlows.get(flowId);
    if (flow === undefined || flow.settled) return;
    flow.cancelled = true;
    flow.settled = true;
    activeAuthFlows.delete(flowId);
    cancelledAuthFlowIds.add(flowId);
    Queue.endUnsafe(flow.events);
  };

  const breakChannel = Effect.fn("OmpGatewayProcess.breakChannel")(function* (
    error: OmpGatewayProcessError,
    terminateChild: boolean,
  ) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    yield* Deferred.fail(readyDeferred, error);
    for (const [requestId, pending] of pendingControls) {
      pendingControls.delete(requestId);
      yield* Deferred.fail(pending.deferred, error);
    }
    for (const [exchangeId, exchange] of activeExchanges) {
      activeExchanges.delete(exchangeId);
      exchange.settled = true;
      notifyIdleWatchdog(exchange);
      yield* Deferred.fail(exchange.headersDeferred, error);
      yield* Deferred.fail(exchange.jsonDeferred, error);
      yield* Queue.fail(exchange.sseQueue, error);
    }
    for (const [exchangeId, cancelledDeferred] of cancelledExchanges) {
      cancelledExchanges.delete(exchangeId);
      Deferred.doneUnsafe(cancelledDeferred, Exit.void);
    }
    for (const [flowId, flow] of activeAuthFlows) {
      activeAuthFlows.delete(flowId);
      flow.settled = true;
      yield* Queue.fail(flow.events, error);
    }
    yield* Queue.fail(outgoing, error);
    if (terminateChild) {
      yield* terminateProcess.pipe(Effect.ignore, Effect.forkIn(scope));
    }
  });

  const failProtocol = (cause?: unknown) => {
    stdoutViolated = true;
    cleanDrainAckReceived = false;
    return breakChannel(
      new OmpGatewayProcessError({
        reason: "protocol-violation",
        ...(cause === undefined ? {} : { cause }),
      }),
      true,
    );
  };

  const applyAccountUpdate = Effect.fnUntraced(function* (
    account: OmpGatewayAccountSnapshot,
    source: OmpGatewayAccountTransitionSource,
  ) {
    if (!readyReceived || lastPublishedAccount === null) {
      yield* failProtocol();
      return false;
    }
    if (!validateAccountTransition(lastPublishedAccount, account, source)) {
      yield* failProtocol();
      return false;
    }
    yield* publishAccount(account);
    return true;
  });

  // Per-frame dispatch stays untraced to avoid a span per streamed SSE event.
  const handleChildFrame = Effect.fnUntraced(function* (
    frame: OmpGatewayChildFrame,
    frameBytes: number,
  ) {
    if (frame.childGeneration !== options.childGeneration) {
      return yield* failProtocol();
    }
    if (drainAckReceived) {
      return yield* failProtocol();
    }

    if (!readyReceived) {
      if (frame.type === "startup_error") {
        const error = new OmpGatewayProcessError({ reason: mapStartupErrorCode(frame.code) });
        yield* Deferred.fail(readyDeferred, error);
        yield* breakChannel(error, true);
        return;
      }
      if (frame.type !== "ready") {
        return yield* failProtocol();
      }
      if (
        frame.protocolVersion !== OMP_GATEWAY_PROTOCOL.protocolVersion ||
        frame.profileFormatVersion !== OMP_GATEWAY_PROTOCOL.profileFormatVersion ||
        frame.capability !== OMP_GATEWAY_PROTOCOL.capability ||
        frame.profileId !== options.profileId ||
        frame.allowedModels.length !== 1 ||
        frame.allowedModels[0] !== OMP_GATEWAY_PROTOCOL.targetModel
      ) {
        const error = new OmpGatewayProcessError({ reason: "incompatible-protocol" });
        yield* Deferred.fail(readyDeferred, error);
        yield* breakChannel(error, true);
        return;
      }
      if (
        options.expectedProvenance !== undefined &&
        (frame.runtimeVersion !== options.expectedProvenance.runtimeVersion ||
          frame.ompCommit !== options.expectedProvenance.ompCommit ||
          frame.t3Commit !== options.expectedProvenance.t3Commit)
      ) {
        const error = new OmpGatewayProcessError({ reason: "incompatible-provenance" });
        yield* Deferred.fail(readyDeferred, error);
        yield* breakChannel(error, true);
        return;
      }
      readyReceived = true;
      yield* publishAccount(frame.account);
      yield* Deferred.succeed(readyDeferred, {
        childGeneration: frame.childGeneration,
        profileId: frame.profileId,
        runtimeVersion: frame.runtimeVersion,
        ompCommit: frame.ompCommit,
        t3Commit: frame.t3Commit,
        allowedModels: frame.allowedModels,
        account: frame.account,
      });
      return;
    }

    switch (frame.type) {
      case "ready":
      case "startup_error":
        return yield* failProtocol();

      case "account.updated":
        yield* applyAccountUpdate(frame.account, "account.updated");
        return;

      case "status.result":
      case "auth.authorize":
      case "auth.manual_input_result":
      case "auth.cancel_result":
      case "auth.sign_out_result":
      case "drain.ack": {
        const pending = pendingControls.get(frame.requestId);
        if (pending === undefined || pending.expectedType !== frame.type) {
          return yield* failProtocol();
        }
        if (pending.flowId !== undefined && "flowId" in frame && frame.flowId !== pending.flowId) {
          return yield* failProtocol();
        }
        if (frame.type === "status.result" || frame.type === "auth.sign_out_result") {
          const applied = yield* applyAccountUpdate(frame.account, frame.type);
          if (!applied) return;
        }
        if (frame.type === "auth.authorize") {
          const flow = activeAuthFlows.get(frame.flowId);
          if (flow === undefined || flow.settled) {
            return yield* failProtocol();
          }
          const expectedBound = flow.mode === "local-callback";
          if (frame.listenerBound !== expectedBound) {
            return yield* failProtocol();
          }
          flow.authorized = true;
          authorizedFlowIds.add(frame.flowId);
        }
        if (frame.type === "auth.cancel_result") {
          const flowMode = flowModes.get(frame.flowId);
          if (
            (flowMode === "manual-only" || !authorizedFlowIds.has(frame.flowId)) &&
            !frame.listenerClosed
          ) {
            return yield* failProtocol();
          }
        }
        if (frame.type === "drain.ack") {
          if (activeExchanges.size > 0 || cancelledExchanges.size > 0) {
            return yield* failProtocol();
          }
          drainAckReceived = true;
          cleanDrainAckReceived =
            frame.refreshPersisted && frame.storeClosed && frame.leaseReleased;
        }
        pendingControls.delete(frame.requestId);
        yield* Deferred.succeed(pending.deferred, frame);
        return;
      }

      case "auth.callback_closed": {
        if (
          !authorizedFlowIds.has(frame.flowId) ||
          flowModes.get(frame.flowId) !== "local-callback" ||
          callbackClosedFlowIds.has(frame.flowId)
        ) {
          return yield* failProtocol();
        }
        callbackClosedFlowIds.add(frame.flowId);
        const closedEvent = { flowId: frame.flowId, port: frame.port } as const;
        yield* PubSub.publish(callbackClosedPubSub, closedEvent);
        if (options.onCallbackClosed !== undefined) {
          yield* options.onCallbackClosed(closedEvent).pipe(Effect.ignore);
        }
        const flow = activeAuthFlows.get(frame.flowId);
        if (flow === undefined || flow.settled) return;
        if (
          !Queue.offerUnsafe(flow.events, {
            type: "callback-closed",
            flowId: frame.flowId,
            port: frame.port,
          })
        ) {
          return yield* failProtocol();
        }
        return;
      }

      case "auth.verifying": {
        if (cancelledAuthFlowIds.has(frame.flowId)) return;
        const flow = activeAuthFlows.get(frame.flowId);
        if (flow === undefined || flow.settled || !flow.authorized || flow.verifyingReceived) {
          return yield* failProtocol();
        }
        flow.verifyingReceived = true;
        if (!Queue.offerUnsafe(flow.events, { type: "verifying", flowId: frame.flowId })) {
          return yield* failProtocol();
        }
        return;
      }

      case "auth.completed": {
        // Correlate to an authorized, still-current flow BEFORE validating or publishing account state.
        if (cancelledAuthFlowIds.delete(frame.flowId)) {
          completedAuthFlowIds.add(frame.flowId);
          return;
        }
        const flow = activeAuthFlows.get(frame.flowId);
        if (
          flow === undefined ||
          flow.settled ||
          flow.cancelled ||
          !flow.authorized ||
          completedAuthFlowIds.has(frame.flowId)
        ) {
          return yield* failProtocol();
        }
        const alreadyPublishedByAccountUpdated =
          lastPublishedAccount !== null &&
          accountSnapshotsEqual(lastPublishedAccount, frame.account) &&
          frame.account.state === "signed-in" &&
          frame.account.lineageTag !== null &&
          frame.account.credentialGeneration > flow.startCredentialGeneration;
        if (!alreadyPublishedByAccountUpdated) {
          if (frame.account.credentialGeneration <= flow.startCredentialGeneration) {
            return yield* failProtocol();
          }
          const applied = yield* applyAccountUpdate(frame.account, "auth.completed");
          if (!applied) return;
        }
        flow.settled = true;
        activeAuthFlows.delete(frame.flowId);
        completedAuthFlowIds.add(frame.flowId);
        if (
          !Queue.offerUnsafe(flow.events, {
            type: "completed",
            flowId: frame.flowId,
            account: frame.account,
          })
        ) {
          return yield* failProtocol();
        }
        yield* Queue.end(flow.events);
        return;
      }

      case "auth.failed": {
        const failedFlowMode = flowModes.get(frame.flowId);
        if (
          (failedFlowMode === "manual-only" || !authorizedFlowIds.has(frame.flowId)) &&
          !frame.listenerClosed
        ) {
          return yield* failProtocol();
        }
        // An immediate port-in-use failure can arrive instead of auth.authorize for auth.start.
        let matchedStart = false;
        for (const [requestId, pending] of pendingControls) {
          if (pending.expectedType === "auth.authorize" && pending.flowId === frame.flowId) {
            pendingControls.delete(requestId);
            matchedStart = true;
            yield* Deferred.succeed(pending.deferred, frame);
          }
        }
        if (matchedStart) {
          const flow = activeAuthFlows.get(frame.flowId);
          if (flow !== undefined) {
            flow.settled = true;
            activeAuthFlows.delete(frame.flowId);
            yield* Queue.end(flow.events);
          }
          completedAuthFlowIds.add(frame.flowId);
          return;
        }
        if (cancelledAuthFlowIds.delete(frame.flowId)) {
          completedAuthFlowIds.add(frame.flowId);
          return;
        }
        const flow = activeAuthFlows.get(frame.flowId);
        if (flow === undefined || flow.settled || completedAuthFlowIds.has(frame.flowId)) {
          return yield* failProtocol();
        }
        flow.settled = true;
        activeAuthFlows.delete(frame.flowId);
        completedAuthFlowIds.add(frame.flowId);
        if (
          !Queue.offerUnsafe(flow.events, {
            type: "failed",
            flowId: frame.flowId,
            code: frame.code,
            listenerClosed: frame.listenerClosed,
          })
        ) {
          return yield* failProtocol();
        }
        yield* Queue.end(flow.events);
        return;
      }

      case "exchange.headers": {
        const exchange = activeExchanges.get(frame.exchangeId);
        if (exchange === undefined) {
          if (cancelledExchanges.has(frame.exchangeId)) return;
          return yield* failProtocol();
        }
        if (exchange.settled || exchange.headersReceived) return yield* failProtocol();
        if (
          frame.attestedModel !== OMP_GATEWAY_PROTOCOL.targetModel ||
          frame.credentialGeneration !== exchange.credentialGeneration ||
          (exchange.expectedStream && frame.contentType !== "text/event-stream") ||
          (!exchange.expectedStream && frame.contentType !== "application/json")
        ) {
          return yield* failProtocol();
        }
        exchange.headersReceived = true;
        exchange.contentType = frame.contentType;
        yield* Deferred.succeed(exchange.headersDeferred, {
          status: frame.status,
          contentType: frame.contentType,
          attestedModel: frame.attestedModel,
          credentialGeneration: frame.credentialGeneration,
        });
        return;
      }

      case "exchange.json": {
        const exchange = activeExchanges.get(frame.exchangeId);
        if (exchange === undefined) {
          const cancelledDeferred = cancelledExchanges.get(frame.exchangeId);
          if (cancelledDeferred !== undefined) {
            cancelledExchanges.delete(frame.exchangeId);
            Deferred.doneUnsafe(cancelledDeferred, Exit.void);
            return;
          }
          return yield* failProtocol();
        }
        if (
          exchange.settled ||
          !exchange.headersReceived ||
          exchange.contentType !== "application/json"
        ) {
          return yield* failProtocol();
        }
        exchange.settled = true;
        activeExchanges.delete(frame.exchangeId);
        yield* Deferred.succeed(exchange.jsonDeferred, frame);
        return;
      }

      case "exchange.sse": {
        const exchange = activeExchanges.get(frame.exchangeId);
        if (exchange === undefined) {
          if (cancelledExchanges.has(frame.exchangeId)) return;
          return yield* failProtocol();
        }
        if (
          exchange.settled ||
          !exchange.headersReceived ||
          exchange.contentType !== "text/event-stream" ||
          frame.seq !== exchange.expectedSeq ||
          exchange.remainingCredits <= 0
        ) {
          return yield* failProtocol();
        }
        exchange.cumulativeBytes += frameBytes;
        if (exchange.cumulativeBytes > OMP_GATEWAY_PROTOCOL.maxExchangeResponseBytes) {
          return yield* failProtocol();
        }
        exchange.expectedSeq += 1;
        exchange.remainingCredits -= 1;
        notifyIdleWatchdog(exchange);
        if (!Queue.offerUnsafe(exchange.sseQueue, { kind: "sse", frame })) {
          return yield* failProtocol();
        }
        return;
      }

      case "exchange.end": {
        const exchange = activeExchanges.get(frame.exchangeId);
        if (exchange === undefined) {
          const cancelledDeferred = cancelledExchanges.get(frame.exchangeId);
          if (cancelledDeferred !== undefined) {
            cancelledExchanges.delete(frame.exchangeId);
            Deferred.doneUnsafe(cancelledDeferred, Exit.void);
            return;
          }
          return yield* failProtocol();
        }
        if (
          exchange.settled ||
          !exchange.headersReceived ||
          exchange.contentType !== "text/event-stream"
        ) {
          return yield* failProtocol();
        }
        exchange.settled = true;
        activeExchanges.delete(frame.exchangeId);
        notifyIdleWatchdog(exchange);
        if (!Queue.offerUnsafe(exchange.sseQueue, { kind: "end", frame })) {
          return yield* failProtocol();
        }
        yield* Queue.end(exchange.sseQueue);
        return;
      }

      case "exchange.error": {
        const exchange = activeExchanges.get(frame.exchangeId);
        if (exchange === undefined) {
          const cancelledDeferred = cancelledExchanges.get(frame.exchangeId);
          if (cancelledDeferred !== undefined) {
            cancelledExchanges.delete(frame.exchangeId);
            Deferred.doneUnsafe(cancelledDeferred, Exit.void);
            return;
          }
          return yield* failProtocol();
        }
        if (
          exchange.settled ||
          (!exchange.headersReceived && frame.phase !== "pre-headers") ||
          (exchange.headersReceived && frame.phase !== "streaming")
        ) {
          return yield* failProtocol();
        }
        if (frame.account !== undefined) {
          const applied = yield* applyAccountUpdate(frame.account, "exchange.error");
          if (!applied) return;
        }
        exchange.settled = true;
        activeExchanges.delete(frame.exchangeId);
        notifyIdleWatchdog(exchange);
        const error = new OmpGatewayExchangeError({
          exchangeId: frame.exchangeId,
          phase: frame.phase,
          code: frame.code,
          ...(frame.status === undefined ? {} : { status: frame.status }),
          ...(frame.retryAfterSeconds === undefined
            ? {}
            : { retryAfterSeconds: frame.retryAfterSeconds }),
        });
        if (!exchange.headersReceived) {
          yield* Deferred.fail(exchange.headersDeferred, error);
        } else if (exchange.contentType === "application/json") {
          yield* Deferred.fail(exchange.jsonDeferred, error);
        } else {
          Queue.offerUnsafe(exchange.sseQueue, { kind: "error", frame });
          yield* Queue.end(exchange.sseQueue);
        }
        return;
      }
    }
  });

  // R-LIFE-2 is enforced by the stdin writer fiber below, which breaks the channel on EPIPE
  // while leaving exitDeferred pending until the OS process actually exits here.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: Effect.fnUntraced(function* (cause) {
        childExited = true;
        yield* removePidRecord;
        yield* Deferred.fail(
          exitDeferred,
          new OmpGatewayProcessError({ reason: "child-exited", cause }),
        );
      }),
      onSuccess: Effect.fnUntraced(function* (code) {
        childExited = true;
        yield* removePidRecord;
        yield* Deferred.succeed(exitDeferred, Number(code));
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const framer = makeByteLineFramer(OMP_GATEWAY_PROTOCOL.maxFrameBytes);
    let violated = false;
    yield* child.stdout.pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          if (violated) return;
          const frames = framer.push(chunk);
          for (const item of frames) {
            if (item.kind === "oversized") {
              violated = true;
              yield* failProtocol();
              return;
            }
            const decoded = decodeGatewayChildFrame(item.bytes);
            if (Result.isFailure(decoded)) {
              violated = true;
              if (
                !readyReceived &&
                (decoded.failure.reason === "incompatible-protocol" ||
                  decoded.failure.reason === "incompatible-profile-format")
              ) {
                const compatError = new OmpGatewayProcessError({
                  reason: decoded.failure.reason,
                });
                yield* Deferred.fail(readyDeferred, compatError);
                yield* breakChannel(compatError, true);
                return;
              }
              yield* failProtocol();
              return;
            }
            yield* handleChildFrame(decoded.success, item.bytes.byteLength);
            if (stdoutViolated) {
              violated = true;
              return;
            }
          }
        }),
      ),
    );
    if (!violated && framer.hasTrailingBytes()) {
      stdoutViolated = true;
      yield* failProtocol();
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        stdoutViolated = true;
        return breakChannel(new OmpGatewayProcessError({ reason: "channel-closed", cause }), true);
      },
      onSuccess: Effect.fnUntraced(function* () {
        if (!readyReceived && !(yield* Deferred.isDone(readyDeferred))) {
          // Zero-frame stdout EOF before ready: end stdin and observe real OS exitCode
          // so R-LAUNCH-6 deterministically prioritizes stdout frames over early exit.
          yield* Queue.end(outgoing).pipe(Effect.ignore);
          const exitResult = yield* Deferred.await(exitDeferred).pipe(Effect.result);
          const error = new OmpGatewayProcessError({
            reason: "incompatible-protocol",
            ...(Result.isSuccess(exitResult) ? { exitCode: exitResult.success } : {}),
          });
          yield* Deferred.fail(readyDeferred, error);
          yield* breakChannel(error, true);
          return;
        }
        yield* breakChannel(
          new OmpGatewayProcessError({ reason: "channel-closed" }),
          !cleanDrainAckReceived,
        );
      }),
    }),
    Effect.ensuring(Deferred.succeed(stdoutDone, undefined)),
    Effect.forkIn(scope),
  );

  // Drain stderr without retaining raw content that could hold vendor error text or credentials.
  yield* child.stderr.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderrBytes += chunk.byteLength;
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      breakChannel(new OmpGatewayProcessError({ reason: "channel-closed", cause }), true),
    ),
    Effect.forkIn(scope),
  );

  const sendFrame =
    /* Multiplexed pipe writes include per-chunk pull frames; avoid a span per write. */
    Effect.fnUntraced(function* (
      frame: OmpGatewayParentFrame,
    ): Effect.fn.Return<void, OmpGatewayProcessError> {
      const encoded = encodeGatewayParentFrame(frame);
      if (Result.isFailure(encoded)) {
        return yield* new OmpGatewayProcessError({
          reason:
            encoded.failure.reason === "frame-too-large"
              ? "request-too-large"
              : "protocol-violation",
        });
      }
      const accepted = yield* Queue.offer(outgoing, encoded.success);
      if (!accepted) {
        return yield* Deferred.await(transportDown);
      }
    });

  const nextRequestId = (prefix: string) =>
    Ref.updateAndGet(nextRequestSeqRef, (seq) => seq + 1).pipe(
      Effect.map((seq) => `${prefix}-${options.childGeneration}-${seq}`),
    );

  const sendControl = Effect.fn("OmpGatewayProcess.sendControl")(function* <
    T extends PendingControlRequest["expectedType"],
  >(input: {
    readonly expectedType: T;
    readonly flowId?: string;
    readonly buildFrame: (requestId: string) => OmpGatewayParentFrame;
    readonly timeoutMs?: number;
    readonly deadlineKind?: OmpGatewayDeadlineKind;
  }): Effect.fn.Return<OmpGatewayChildFrame, OmpGatewayProcessError> {
    if (draining && input.expectedType !== "drain.ack") {
      return yield* new OmpGatewayProcessError({ reason: "channel-closed" });
    }
    if (pendingControls.size >= OMP_GATEWAY_PROTOCOL.maxPendingControls) {
      return yield* new OmpGatewayProcessError({ reason: "control-limit-reached" });
    }
    const requestId = yield* nextRequestId("ctl");
    const deferred = yield* Deferred.make<OmpGatewayChildFrame, OmpGatewayProcessError>();
    pendingControls.set(requestId, {
      expectedType: input.expectedType,
      ...(input.flowId === undefined ? {} : { flowId: input.flowId }),
      deferred,
    });
    const timeoutMs = input.timeoutMs ?? options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    // Bound both outbound enqueue (against a stalled stdin pipe) and reply wait under one deadline.
    return yield* withDeadline(
      sendFrame(input.buildFrame(requestId)).pipe(
        Effect.andThen(Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown))),
      ),
      awaitDeadline(input.deadlineKind ?? "control", timeoutMs),
      () => Effect.fail(new OmpGatewayProcessError({ reason: "request-timeout" })),
    ).pipe(Effect.ensuring(Effect.sync(() => pendingControls.delete(requestId))));
  });

  // Initiate the versioned hello -> ready handshake inside the single startup deadline.
  const readyInfo = yield* withDeadline(
    sendFrame({
      type: "hello",
      protocolVersion: OMP_GATEWAY_PROTOCOL.protocolVersion,
      profileFormatVersion: OMP_GATEWAY_PROTOCOL.profileFormatVersion,
      capability: OMP_GATEWAY_PROTOCOL.capability,
      childGeneration: options.childGeneration,
      profileId: options.profileId,
      allowedModel: OMP_GATEWAY_PROTOCOL.targetModel,
    }).pipe(Effect.andThen(Deferred.await(readyDeferred))),
    awaitDeadline("startup", options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS),
    () =>
      breakChannel(new OmpGatewayProcessError({ reason: "handshake-timeout" }), true).pipe(
        Effect.andThen(Effect.fail(new OmpGatewayProcessError({ reason: "handshake-timeout" }))),
      ),
  ).pipe(
    Effect.tapError(() =>
      Effect.logDebug("Managed OMP gateway handshake failed.", {
        childGeneration: options.childGeneration,
        stderrBytes,
      }),
    ),
  );

  const getStatus: OmpGatewayProcess["getStatus"] = Effect.fn("OmpGatewayProcess.getStatus")(
    function* (timeoutMs) {
      const reply = yield* sendControl({
        expectedType: "status.result",
        buildFrame: (requestId) => ({
          type: "status.get",
          childGeneration: options.childGeneration,
          requestId,
        }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      if (reply.type !== "status.result") {
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }
      return reply.account;
    },
  );

  const startAuth: OmpGatewayProcess["startAuth"] = Effect.fn("OmpGatewayProcess.startAuth")(
    function* (input) {
      if (draining) {
        return yield* new OmpGatewayProcessError({ reason: "channel-closed" });
      }
      if (usedAuthFlowIds.has(input.flowId) || activeAuthFlows.has(input.flowId)) {
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }
      usedAuthFlowIds.add(input.flowId);
      flowModes.set(input.flowId, input.mode);
      const eventsQueue = yield* Queue.bounded<
        OmpGatewayAuthFlowEvent,
        OmpGatewayProcessError | Cause.Done
      >(OMP_GATEWAY_PROTOCOL.maxAuthFlowEvents);
      const flowState: ActiveAuthFlowState = {
        flowId: input.flowId,
        mode: input.mode,
        startCredentialGeneration: lastPublishedAccount?.credentialGeneration ?? 0,
        events: eventsQueue,
        authorized: false,
        verifyingReceived: false,
        cancelled: false,
        settled: false,
      };
      activeAuthFlows.set(input.flowId, flowState);
      const authScope = yield* Effect.scope;
      yield* Scope.addFinalizer(
        authScope,
        Effect.sync(() => {
          discardAuthFlow(input.flowId);
        }),
      );

      const timeoutMs = input.timeoutMs ?? OMP_GATEWAY_PROTOCOL.interactiveAuthDeadlineMs;
      const reply = yield* sendControl({
        expectedType: "auth.authorize",
        flowId: input.flowId,
        buildFrame: (requestId) => ({
          type: "auth.start",
          childGeneration: options.childGeneration,
          requestId,
          flowId: input.flowId,
          mode: input.mode,
          ...(input.mode === "local-callback"
            ? { callbackPort: OMP_GATEWAY_PROTOCOL.oauthCallbackPort }
            : {}),
          timeoutMs,
        }),
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            flowState.settled = true;
            activeAuthFlows.delete(input.flowId);
          }),
        ),
      );

      if (reply.type === "auth.failed") {
        flowState.settled = true;
        activeAuthFlows.delete(input.flowId);
        yield* Queue.end(eventsQueue).pipe(Effect.ignore);
        return {
          ok: false,
          flowId: reply.flowId,
          code: reply.code,
          listenerClosed: reply.listenerClosed,
        } satisfies OmpGatewayAuthStartResult;
      }
      if (reply.type !== "auth.authorize") {
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }
      if (
        (input.mode === "manual-only" && reply.listenerBound) ||
        (input.mode === "local-callback" && !reply.listenerBound)
      ) {
        yield* failProtocol();
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }
      const validatedUrl = validateManagedOAuthAuthorizeUrl(reply.authorizationUrl);
      if (!validatedUrl.ok) {
        yield* failProtocol();
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }

      return {
        ok: true,
        authorize: {
          flowId: reply.flowId,
          authorizationUrl: validatedUrl.url,
          expectedState: validatedUrl.state,
          redirectUri: reply.redirectUri,
          listenerBound: reply.listenerBound,
          expiresAt: reply.expiresAt,
        },
        events: Stream.fromQueue(eventsQueue),
      } satisfies OmpGatewayAuthStartResult;
    },
  );

  const submitManualAuthInput: OmpGatewayProcess["submitManualAuthInput"] = Effect.fn(
    "OmpGatewayProcess.submitManualAuthInput",
  )(function* (input) {
    const reply = yield* sendControl({
      expectedType: "auth.manual_input_result",
      flowId: input.flowId,
      buildFrame: (requestId) => ({
        type: "auth.manual_input",
        childGeneration: options.childGeneration,
        requestId,
        flowId: input.flowId,
        code: input.code,
        state: input.state,
      }),
    });
    if (reply.type !== "auth.manual_input_result") {
      return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
    }
    return {
      accepted: reply.accepted,
      ...(reply.reason === undefined ? {} : { reason: reply.reason }),
    };
  });

  const cancelAuth: OmpGatewayProcess["cancelAuth"] = Effect.fn("OmpGatewayProcess.cancelAuth")(
    function* (flowId) {
      // Mark cancelled synchronously BEFORE sending auth.cancel so a racing auth.completed
      // arriving in the same stdout chunk as auth.cancel_result can never publish.
      discardAuthFlow(flowId);
      const reply = yield* sendControl({
        expectedType: "auth.cancel_result",
        flowId,
        buildFrame: (requestId) => ({
          type: "auth.cancel",
          childGeneration: options.childGeneration,
          requestId,
          flowId,
        }),
      });
      if (reply.type !== "auth.cancel_result") {
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }
      return { cancelled: reply.cancelled, listenerClosed: reply.listenerClosed };
    },
  );

  const signOut: OmpGatewayProcess["signOut"] = Effect.fn("OmpGatewayProcess.signOut")(
    function* () {
      const reply = yield* sendControl({
        expectedType: "auth.sign_out_result",
        buildFrame: (requestId) => ({
          type: "auth.sign_out",
          childGeneration: options.childGeneration,
          requestId,
        }),
      });
      if (reply.type !== "auth.sign_out_result") {
        return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
      }
      return reply.account;
    },
  );

  // Non-blocking cancellation teardown: never stall on a full outgoing queue when stdin is blocked,
  // and arm cancelTerminalDeadlineMs (R-DEADLINE-12) so a missing child terminal fails closed.
  const cancelExchangeAndArmTerminalDeadline = Effect.fnUntraced(function* (
    exchangeId: string,
    reason: OmpGatewayCancelReason,
  ) {
    if (yield* Deferred.isDone(transportDown)) return;
    if (cancelledExchanges.has(exchangeId)) return;
    const encoded = encodeGatewayParentFrame({
      type: "exchange.cancel",
      childGeneration: options.childGeneration,
      exchangeId,
      reason,
    });
    if (Result.isFailure(encoded)) return;
    const terminalReceived = Deferred.makeUnsafe<void>();
    cancelledExchanges.set(exchangeId, terminalReceived);
    if (!Queue.offerUnsafe(outgoing, encoded.success)) {
      yield* breakChannel(new OmpGatewayProcessError({ reason: "channel-closed" }), true);
      return;
    }
    if (!cancelledExchanges.has(exchangeId) || (yield* Deferred.isDone(transportDown))) {
      cancelledExchanges.delete(exchangeId);
      Deferred.doneUnsafe(terminalReceived, Exit.void);
      return;
    }
    const cancelTimeoutMs =
      options.cancelTerminalDeadlineMs !== undefined &&
      Number.isFinite(options.cancelTerminalDeadlineMs)
        ? Math.max(
            OMP_GATEWAY_PROTOCOL.cancelTerminalDeadlineMs,
            Math.floor(options.cancelTerminalDeadlineMs),
          )
        : OMP_GATEWAY_PROTOCOL.cancelTerminalDeadlineMs;
    yield* Effect.raceFirst(
      Deferred.await(terminalReceived).pipe(Effect.as("resolved" as const)),
      Effect.raceFirst(
        Deferred.await(transportDown).pipe(
          Effect.as("down" as const),
          Effect.orElseSucceed(() => "down" as const),
        ),
        awaitDeadline("cancel-terminal", cancelTimeoutMs).pipe(Effect.as("timeout" as const)),
      ),
    ).pipe(
      Effect.flatMap((outcome) =>
        outcome === "timeout" && cancelledExchanges.has(exchangeId) ? failProtocol() : Effect.void,
      ),
      Effect.ignore,
      Effect.forkIn(scope, { startImmediately: true }),
    );
  });

  const openExchange: OmpGatewayProcess["openExchange"] = Effect.fn(
    "OmpGatewayProcess.openExchange",
  )(function* (input) {
    if (draining) {
      return yield* new OmpGatewayExchangeError({
        exchangeId: input.exchangeId,
        phase: "pre-headers",
        code: "draining" satisfies OmpGatewayExchangeErrorCode,
      });
    }
    if (
      activeExchanges.size + cancelledExchanges.size >=
      OMP_GATEWAY_PROTOCOL.maxConcurrentExchanges
    ) {
      return yield* new OmpGatewayProcessError({ reason: "exchange-limit-reached" });
    }
    if (usedExchangeIds.has(input.exchangeId)) {
      return yield* new OmpGatewayProcessError({ reason: "protocol-violation" });
    }
    usedExchangeIds.add(input.exchangeId);

    const initialCredits = input.initialCredits ?? OMP_GATEWAY_PROTOCOL.defaultInitialCredits;
    const headerDeadlineMs = input.headerDeadlineMs ?? OMP_GATEWAY_PROTOCOL.headerDeadlineMs;
    const idleDeadlineMs = input.idleDeadlineMs ?? OMP_GATEWAY_PROTOCOL.idleDeadlineMs;
    const exchangeScope = yield* Effect.scope;

    const exchangeState: ActiveExchangeState = {
      exchangeId: input.exchangeId,
      credentialGeneration: input.credentialGeneration,
      initialCredits,
      expectedStream: input.stream,
      headersDeferred: yield* Deferred.make<
        OmpGatewayExchangeHeaders,
        OmpGatewayProcessError | OmpGatewayExchangeError
      >(),
      jsonDeferred: yield* Deferred.make<
        Extract<OmpGatewayChildFrame, { type: "exchange.json" }>,
        OmpGatewayProcessError | OmpGatewayExchangeError
      >(),
      sseQueue: yield* Queue.bounded<
        InternalExchangeQueueItem,
        OmpGatewayProcessError | OmpGatewayExchangeError | Cause.Done
      >(initialCredits + 1),
      headersReceived: false,
      contentType: undefined,
      expectedSeq: 0,
      remainingCredits: initialCredits,
      cumulativeBytes: 0,
      idleGeneration: 0,
      idleWake: yield* Deferred.make<void>(),
      settled: false,
    };

    activeExchanges.set(input.exchangeId, exchangeState);
    yield* Scope.addFinalizer(
      exchangeScope,
      Effect.suspend(() => {
        if (exchangeState.settled) return Effect.void;
        exchangeState.settled = true;
        activeExchanges.delete(input.exchangeId);
        notifyIdleWatchdog(exchangeState);
        return cancelExchangeAndArmTerminalDeadline(input.exchangeId, "client-disconnected");
      }),
    );

    // Bound both outbound enqueue (stalled stdin) and header wait under one headerDeadlineMs.
    const headers = yield* withDeadline(
      sendFrame({
        type: "exchange.start",
        childGeneration: options.childGeneration,
        exchangeId: input.exchangeId,
        credentialGeneration: input.credentialGeneration,
        lineageTag: input.lineageTag,
        targetModel: OMP_GATEWAY_PROTOCOL.targetModel,
        stream: input.stream,
        initialCredits,
        headerDeadlineMs,
        idleDeadlineMs,
        body: input.body,
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            exchangeState.settled = true;
            activeExchanges.delete(input.exchangeId);
            notifyIdleWatchdog(exchangeState);
          }),
        ),
        Effect.andThen(
          Effect.raceFirst(
            Deferred.await(exchangeState.headersDeferred),
            Deferred.await(transportDown),
          ),
        ),
      ),
      awaitDeadline("header", headerDeadlineMs),
      () =>
        Effect.suspend(() => {
          exchangeState.settled = true;
          activeExchanges.delete(input.exchangeId);
          notifyIdleWatchdog(exchangeState);
          return cancelExchangeAndArmTerminalDeadline(input.exchangeId, "timeout").pipe(
            Effect.andThen(
              Effect.fail(
                new OmpGatewayExchangeError({
                  exchangeId: input.exchangeId,
                  phase: "pre-headers",
                  code: "header-timeout" satisfies OmpGatewayExchangeErrorCode,
                }),
              ),
            ),
          );
        }),
    );

    if (headers.contentType === "application/json") {
      const jsonFrame = yield* withDeadline(
        Effect.raceFirst(Deferred.await(exchangeState.jsonDeferred), Deferred.await(transportDown)),
        awaitDeadline("idle", idleDeadlineMs),
        () =>
          Effect.suspend(() => {
            exchangeState.settled = true;
            activeExchanges.delete(input.exchangeId);
            notifyIdleWatchdog(exchangeState);
            return cancelExchangeAndArmTerminalDeadline(input.exchangeId, "timeout").pipe(
              Effect.andThen(
                Effect.fail(
                  new OmpGatewayExchangeError({
                    exchangeId: input.exchangeId,
                    phase: "streaming",
                    code: "idle-timeout" satisfies OmpGatewayExchangeErrorCode,
                  }),
                ),
              ),
            );
          }),
      );
      return {
        kind: "json",
        headers,
        body: jsonFrame.body,
        terminal: jsonFrame.terminal,
      } satisfies OmpGatewayExchangeReply;
    }

    // R-DEADLINE-5 & R-EXCH-4: credit-aware SSE idle watchdog runs while remainingCredits > 0
    // (even before consumer pulls) and pauses while remainingCredits === 0 (intentional backpressure).
    yield* Effect.gen(function* () {
      while (!exchangeState.settled) {
        const wake = exchangeState.idleWake;
        if (exchangeState.remainingCredits <= 0) {
          yield* Deferred.await(wake);
          continue;
        }
        const genBefore = exchangeState.idleGeneration;
        const outcome = yield* Effect.raceFirst(
          Deferred.await(wake).pipe(Effect.as("reset" as const)),
          Effect.raceFirst(
            Deferred.await(transportDown).pipe(
              Effect.as("down" as const),
              Effect.orElseSucceed(() => "down" as const),
            ),
            awaitDeadline("idle", idleDeadlineMs).pipe(Effect.as("timeout" as const)),
          ),
        );
        if (outcome === "down" || exchangeState.settled) return;
        if (outcome === "reset") continue;
        if (
          exchangeState.settled ||
          exchangeState.remainingCredits <= 0 ||
          exchangeState.idleGeneration !== genBefore
        ) {
          continue;
        }
        exchangeState.settled = true;
        activeExchanges.delete(input.exchangeId);
        yield* cancelExchangeAndArmTerminalDeadline(input.exchangeId, "timeout");
        yield* Queue.fail(
          exchangeState.sseQueue,
          new OmpGatewayExchangeError({
            exchangeId: input.exchangeId,
            phase: "streaming",
            code: "idle-timeout" satisfies OmpGatewayExchangeErrorCode,
          }),
        ).pipe(Effect.ignore);
        return;
      }
    }).pipe(Effect.ignore, Effect.forkIn(exchangeScope, { startImmediately: true }));

    // Pull-based SSE stream replenishes credits in batches so slow exchanges backpressure themselves.
    const replenishBatch = Math.max(1, Math.floor(initialCredits / 2));
    const pullNext = Effect.fnUntraced(function* (
      unreplenished: number,
    ): Effect.fn.Return<
      readonly [ReadonlyArray<OmpGatewaySseStreamItem>, Option.Option<number>],
      OmpGatewayProcessError | OmpGatewayExchangeError
    > {
      const taken = yield* Queue.take(exchangeState.sseQueue).pipe(
        Effect.asSome,
        Effect.catchIf(Cause.isDone, () => Effect.succeedNone),
      );
      if (Option.isNone(taken)) {
        return [[], Option.none<number>()] as const;
      }
      const item = taken.value;
      if (item.kind === "error") {
        return yield* new OmpGatewayExchangeError({
          exchangeId: input.exchangeId,
          phase: item.frame.phase,
          code: item.frame.code,
          ...(item.frame.status === undefined ? {} : { status: item.frame.status }),
          ...(item.frame.retryAfterSeconds === undefined
            ? {}
            : { retryAfterSeconds: item.frame.retryAfterSeconds }),
        });
      }
      if (item.kind === "end") {
        return [
          [
            {
              kind: "end",
              attestedModel: item.frame.attestedModel,
              terminal: item.frame.terminal,
            } satisfies OmpGatewaySseStreamItem,
          ],
          Option.none<number>(),
        ] as const;
      }
      let nextUnreplenished = unreplenished + 1;
      if (nextUnreplenished >= replenishBatch && !exchangeState.settled) {
        const grant = nextUnreplenished;
        nextUnreplenished = 0;
        exchangeState.remainingCredits += grant;
        yield* withDeadline(
          sendFrame({
            type: "exchange.pull",
            childGeneration: options.childGeneration,
            exchangeId: input.exchangeId,
            credits: grant,
          }),
          awaitDeadline("idle", idleDeadlineMs),
          () =>
            Effect.suspend(() => {
              exchangeState.settled = true;
              activeExchanges.delete(input.exchangeId);
              notifyIdleWatchdog(exchangeState);
              return cancelExchangeAndArmTerminalDeadline(input.exchangeId, "timeout").pipe(
                Effect.andThen(
                  Effect.fail(
                    new OmpGatewayExchangeError({
                      exchangeId: input.exchangeId,
                      phase: "streaming",
                      code: "idle-timeout" satisfies OmpGatewayExchangeErrorCode,
                    }),
                  ),
                ),
              );
            }),
        );
        notifyIdleWatchdog(exchangeState);
      }
      return [
        [
          {
            kind: "sse",
            seq: item.frame.seq,
            event: item.frame.event,
            data: item.frame.data,
          } satisfies OmpGatewaySseStreamItem,
        ],
        Option.some(nextUnreplenished),
      ] as const;
    });

    return {
      kind: "sse",
      headers,
      stream: Stream.paginate(0, pullNext),
    } satisfies OmpGatewayExchangeReply;
  });

  const drain: OmpGatewayProcess["drain"] = Effect.fn("OmpGatewayProcess.drain")(function* (
    reason,
    timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  ) {
    draining = true;
    // R-DEADLINE-3 & R-DRAIN-2: one single combined deadline covers drain send, drain.ack,
    // all three success claims, clean stdout EOF, stdin EOF, and confirmed OS exit code 0.
    const requestId = yield* nextRequestId("ctl");
    const deferred = yield* Deferred.make<OmpGatewayChildFrame, OmpGatewayProcessError>();
    pendingControls.set(requestId, {
      expectedType: "drain.ack",
      deferred,
    });
    const runDrain = Effect.gen(function* () {
      yield* sendFrame({
        type: "drain",
        childGeneration: options.childGeneration,
        requestId,
        reason,
      }).pipe(
        Effect.mapError(
          (error) => new OmpGatewayProcessError({ reason: "drain-failed", cause: error }),
        ),
      );
      const reply = yield* Effect.raceFirst(
        Deferred.await(deferred),
        Deferred.await(transportDown),
      ).pipe(
        Effect.mapError(
          (error) => new OmpGatewayProcessError({ reason: "drain-failed", cause: error }),
        ),
      );
      if (
        reply.type !== "drain.ack" ||
        !reply.refreshPersisted ||
        !reply.storeClosed ||
        !reply.leaseReleased
      ) {
        return yield* new OmpGatewayProcessError({ reason: "drain-failed" });
      }
      // End stdin cleanly so the child exits normally after flushing drain.ack.
      yield* Queue.end(outgoing);
      const [exitCode] = yield* Effect.all(
        [
          Deferred.await(exitDeferred).pipe(
            Effect.mapError(
              (error) => new OmpGatewayProcessError({ reason: "drain-failed", cause: error }),
            ),
          ),
          Deferred.await(stdoutDone),
        ],
        { concurrency: "unbounded" },
      );
      if (stdoutViolated) {
        return yield* new OmpGatewayProcessError({ reason: "drain-failed" });
      }
      if (exitCode !== 0) {
        return yield* new OmpGatewayProcessError({ reason: "drain-failed", exitCode });
      }
      return {
        refreshPersisted: true,
        storeClosed: true,
        leaseReleased: true,
        exitCode: 0,
      } satisfies OmpGatewayDrainResult;
    }).pipe(Effect.ensuring(Effect.sync(() => pendingControls.delete(requestId))));

    return yield* withDeadline(runDrain, awaitDeadline("drain", timeoutMs), () =>
      Effect.fail(new OmpGatewayProcessError({ reason: "drain-timeout" })),
    );
  });

  return {
    childGeneration: options.childGeneration,
    profileId: options.profileId,
    ready: readyInfo,
    currentAccount: SubscriptionRef.get(currentAccountRef),
    accountUpdates: Stream.scoped(
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(accountUpdatesPubSub);
          const current = lastPublishedAccount ?? (yield* SubscriptionRef.get(currentAccountRef));
          return Stream.concat(Stream.succeed(current), Stream.fromSubscription(subscription));
        }),
      ),
    ),
    callbackClosedEvents: Stream.fromPubSub(callbackClosedPubSub),
    activeExchangeCount: Effect.sync(() => activeExchanges.size + cancelledExchanges.size),
    hasActiveAuthFlow: Effect.sync(() => activeAuthFlows.size > 0),
    getStatus,
    startAuth,
    submitManualAuthInput,
    cancelAuth,
    discardAuthFlow,
    signOut,
    openExchange,
    drain,
    exited: Deferred.await(exitDeferred),
    terminate: breakChannel(new OmpGatewayProcessError({ reason: "channel-closed" }), true).pipe(
      Effect.andThen(terminateProcess),
      Effect.ignore,
      Effect.uninterruptible,
    ),
  } satisfies OmpGatewayProcess;
});
