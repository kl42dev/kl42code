import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const OMP_GATEWAY_PROTOCOL = {
  protocolVersion: 1,
  profileFormatVersion: 1,
  capability: "managed-responses-gateway-v1",
  provider: "anthropic",
  targetModel: "anthropic/claude-opus-5-5",
  codexAlias: "claude-opus-5-5",
  cliVerb: ["auth-gateway", "managed"],
  oauthCallbackPort: 54545,
  oauthCallbackPath: "/callback",
  oauthRedirectUri: "http://localhost:54545/callback",
  oauthAuthorizeOrigin: "https://claude.ai",
  oauthAuthorizePath: "/oauth/authorize",
  headerDeadlineMs: 30_000,
  idleDeadlineMs: 120_000,
  authNetworkDeadlineMs: 30_000,
  interactiveAuthDeadlineMs: 300_000,
  grantEstimatedTtlMs: 30 * 24 * 60 * 60 * 1000,
  maxControlFrameBytes: 64 * 1024,
  maxSseEventBytes: 256 * 1024,
  maxExchangeRequestBytes: 4 * 1024 * 1024,
  maxExchangeResponseBytes: 4 * 1024 * 1024,
  maxFrameBytes: 4 * 1024 * 1024 + 64 * 1024,
  maxConcurrentExchanges: 4,
  maxQueuedOutboundFrames: 64,
  defaultInitialCredits: 16,
  maxCredits: 256,
  privateProfileSubpath: "model-gateway-private/claude-omp",
  incompatibleRuntimeMessage: "This WS OMP version cannot run the Claude subscription preset",
  portInUseMessage: "Port 54545 is already in use. Free port 54545 and retry.",
} as const;

export function buildManagedOmpGatewayArgs(profileDir: string): ReadonlyArray<string> {
  return [
    ...OMP_GATEWAY_PROTOCOL.cliVerb,
    "--protocol-version",
    String(OMP_GATEWAY_PROTOCOL.protocolVersion),
    "--profile-dir",
    profileDir,
  ];
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const SafeId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/));
const GitCommitHex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const WsOmpVersion = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+-ws\.[1-9]\d*\.[1-9]\d*$/),
);
const IsoTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/),
);
const AccountLabel = Schema.String.check(Schema.isPattern(/^[^\x00-\x1f\x7f]{1,256}$/));
const OAuthCode = Schema.String.check(Schema.isPattern(/^[^\x00-\x20\x7f#]{1,4096}$/));
const OAuthState = Schema.String.check(Schema.isPattern(/^[^\x00-\x20\x7f#]{1,1024}$/));
const AuthorizeUrl = Schema.String.check(
  Schema.isMaxLength(8_192),
  Schema.isPattern(/^https:\/\/claude\.ai\/oauth\/authorize\?[^\x00-\x20\x7f]+$/),
);
const SseEventName = Schema.String.check(Schema.isPattern(/^[a-z0-9._-]{1,128}$/));
const TargetModel = Schema.Literal(OMP_GATEWAY_PROTOCOL.targetModel);
const Capability = Schema.Literal(OMP_GATEWAY_PROTOCOL.capability);
const ProtocolVersion = Schema.Literal(OMP_GATEWAY_PROTOCOL.protocolVersion);
const ProfileFormatVersion = Schema.Literal(OMP_GATEWAY_PROTOCOL.profileFormatVersion);
const Credits = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: OMP_GATEWAY_PROTOCOL.maxCredits }),
);
const RetryAfterSeconds = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 }));

const OmpGatewayAuthFailureCode = Schema.Literals([
  "port-in-use",
  "cancelled",
  "timed-out",
  "invalid-callback",
  "state-mismatch",
  "denied",
  "token-exchange-failed",
  "network-error",
  "already-in-progress",
  "profile-error",
]);
export type OmpGatewayAuthFailureCode = typeof OmpGatewayAuthFailureCode.Type;

const OmpGatewayStartupErrorCode = Schema.Literals([
  "unsupported-protocol-version",
  "unsupported-profile-format",
  "profile-lease-held",
  "profile-corrupt",
  "startup-failed",
]);
export type OmpGatewayStartupErrorCode = typeof OmpGatewayStartupErrorCode.Type;

const OmpGatewayExchangeErrorCode = Schema.Literals([
  "signed-out",
  "sign-in-expired",
  "sign-in-invalidated",
  "credential-generation-mismatch",
  "lineage-mismatch",
  "transient-refresh-failed",
  "rate-limited",
  "entitlement-denied",
  "model-mismatch",
  "invalid-request",
  "unsupported-input",
  "upstream-rejected",
  "upstream-unavailable",
  "invalid-upstream-response",
  "reflection-blocked",
  "header-timeout",
  "idle-timeout",
  "cancelled",
  "draining",
]);
export type OmpGatewayExchangeErrorCode = typeof OmpGatewayExchangeErrorCode.Type;

const OmpGatewayAccountSnapshot = Schema.Struct({
  credentialGeneration: NonNegativeInt,
  state: Schema.Literals(["signed-out", "signed-in", "expired", "invalidated", "transient-error"]),
  accountLabel: Schema.NullOr(AccountLabel),
  lineageTag: Schema.NullOr(SafeId),
  authorizedAt: Schema.NullOr(IsoTimestamp),
  estimatedExpiresAt: Schema.NullOr(IsoTimestamp),
  invalidatedReason: Schema.NullOr(OmpGatewayAuthFailureCode),
  refresherActive: Schema.Boolean,
});
export type OmpGatewayAccountSnapshot = typeof OmpGatewayAccountSnapshot.Type;

const OmpGatewayUsage = Schema.Struct({
  inputTokens: Schema.optionalKey(NonNegativeInt),
  outputTokens: Schema.optionalKey(NonNegativeInt),
  cachedInputTokens: Schema.optionalKey(NonNegativeInt),
});
export type OmpGatewayUsage = typeof OmpGatewayUsage.Type;

const OmpGatewayTerminalOutcome = Schema.Struct({
  status: Schema.Literals(["completed", "incomplete", "failed", "cancelled"]),
  stopReason: Schema.Literals([
    "end-turn",
    "tool-calls",
    "max-output-tokens",
    "context-length",
    "pause",
    "compaction",
    "stop-sequence",
    "cancelled",
    "error",
  ]),
  usage: Schema.optionalKey(OmpGatewayUsage),
});
export type OmpGatewayTerminalOutcome = typeof OmpGatewayTerminalOutcome.Type;

const OmpGatewayDrainReason = Schema.Literals([
  "maintenance",
  "disable",
  "remove",
  "shutdown",
  "runtime-replaced",
]);
export type OmpGatewayDrainReason = typeof OmpGatewayDrainReason.Type;

const OmpGatewayCancelReason = Schema.Literals([
  "client-disconnected",
  "grant-revoked",
  "attempt-failed",
  "timeout",
  "shutdown",
]);
export type OmpGatewayCancelReason = typeof OmpGatewayCancelReason.Type;

const OmpGatewayParentFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocolVersion: ProtocolVersion,
    profileFormatVersion: ProfileFormatVersion,
    capability: Capability,
    childGeneration: PositiveInt,
    profileId: SafeId,
    allowedModel: TargetModel,
  }),
  Schema.Struct({
    type: Schema.Literal("status.get"),
    childGeneration: PositiveInt,
    requestId: SafeId,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.start"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    flowId: SafeId,
    mode: Schema.Literals(["local-callback", "manual-only"]),
    callbackPort: Schema.optionalKey(Schema.Literal(OMP_GATEWAY_PROTOCOL.oauthCallbackPort)),
    timeoutMs: Schema.Int.check(
      Schema.isBetween({ minimum: 1_000, maximum: OMP_GATEWAY_PROTOCOL.interactiveAuthDeadlineMs }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("auth.manual_input"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    flowId: SafeId,
    code: OAuthCode,
    state: Schema.NullOr(OAuthState),
  }),
  Schema.Struct({
    type: Schema.Literal("auth.cancel"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    flowId: SafeId,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.sign_out"),
    childGeneration: PositiveInt,
    requestId: SafeId,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.start"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    credentialGeneration: PositiveInt,
    lineageTag: SafeId,
    targetModel: TargetModel,
    stream: Schema.Boolean,
    initialCredits: Credits,
    headerDeadlineMs: Schema.Int.check(
      Schema.isBetween({ minimum: 1_000, maximum: OMP_GATEWAY_PROTOCOL.headerDeadlineMs }),
    ),
    idleDeadlineMs: Schema.Int.check(
      Schema.isBetween({ minimum: 1_000, maximum: OMP_GATEWAY_PROTOCOL.idleDeadlineMs }),
    ),
    body: Schema.JsonObject,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.pull"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    credits: Credits,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.cancel"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    reason: OmpGatewayCancelReason,
  }),
  Schema.Struct({
    type: Schema.Literal("drain"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    reason: OmpGatewayDrainReason,
  }),
]);
export type OmpGatewayParentFrame = typeof OmpGatewayParentFrame.Type;

const OmpGatewayChildFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    protocolVersion: ProtocolVersion,
    profileFormatVersion: ProfileFormatVersion,
    capability: Capability,
    childGeneration: PositiveInt,
    profileId: SafeId,
    runtimeVersion: WsOmpVersion,
    ompCommit: GitCommitHex,
    t3Commit: GitCommitHex,
    allowedModels: Schema.Array(TargetModel).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    account: OmpGatewayAccountSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("startup_error"),
    childGeneration: PositiveInt,
    code: OmpGatewayStartupErrorCode,
  }),
  Schema.Struct({
    type: Schema.Literal("status.result"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    account: OmpGatewayAccountSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("account.updated"),
    childGeneration: PositiveInt,
    account: OmpGatewayAccountSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.authorize"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    flowId: SafeId,
    authorizationUrl: AuthorizeUrl,
    redirectUri: Schema.Literal(OMP_GATEWAY_PROTOCOL.oauthRedirectUri),
    listenerBound: Schema.Boolean,
    expiresAt: IsoTimestamp,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.callback_closed"),
    childGeneration: PositiveInt,
    flowId: SafeId,
    port: Schema.Literal(OMP_GATEWAY_PROTOCOL.oauthCallbackPort),
  }),
  Schema.Struct({
    type: Schema.Literal("auth.verifying"),
    childGeneration: PositiveInt,
    flowId: SafeId,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.completed"),
    childGeneration: PositiveInt,
    flowId: SafeId,
    account: OmpGatewayAccountSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.failed"),
    childGeneration: PositiveInt,
    flowId: SafeId,
    code: OmpGatewayAuthFailureCode,
    listenerClosed: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.manual_input_result"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    flowId: SafeId,
    accepted: Schema.Boolean,
    reason: Schema.optionalKey(
      Schema.Literals(["flow-not-found", "already-settled", "invalid-code", "state-mismatch"]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("auth.cancel_result"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    flowId: SafeId,
    cancelled: Schema.Boolean,
    listenerClosed: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("auth.sign_out_result"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    account: OmpGatewayAccountSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.headers"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    status: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 })),
    contentType: Schema.Literals(["application/json", "text/event-stream"]),
    attestedModel: TargetModel,
    credentialGeneration: PositiveInt,
    retryAfterSeconds: Schema.optionalKey(RetryAfterSeconds),
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.json"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    attestedModel: TargetModel,
    body: Schema.JsonObject,
    terminal: OmpGatewayTerminalOutcome,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.sse"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    seq: NonNegativeInt,
    event: SseEventName,
    data: Schema.JsonObject,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.end"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    attestedModel: TargetModel,
    terminal: OmpGatewayTerminalOutcome,
  }),
  Schema.Struct({
    type: Schema.Literal("exchange.error"),
    childGeneration: PositiveInt,
    exchangeId: SafeId,
    phase: Schema.Literals(["pre-headers", "streaming"]),
    code: OmpGatewayExchangeErrorCode,
    status: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 }))),
    retryAfterSeconds: Schema.optionalKey(RetryAfterSeconds),
    account: Schema.optionalKey(OmpGatewayAccountSnapshot),
  }),
  Schema.Struct({
    type: Schema.Literal("drain.ack"),
    childGeneration: PositiveInt,
    requestId: SafeId,
    refreshPersisted: Schema.Boolean,
    storeClosed: Schema.Boolean,
    leaseReleased: Schema.Boolean,
  }),
]);
export type OmpGatewayChildFrame = typeof OmpGatewayChildFrame.Type;

const WsOmpRuntimeDeactivateBlockedReason = Schema.Literals([
  "not-installed",
  "has-previous-receipt",
  "shared-with-omp-instance",
  "busy",
  "host-unsupported",
]);
export type WsOmpRuntimeDeactivateBlockedReason = typeof WsOmpRuntimeDeactivateBlockedReason.Type;

const WsOmpRuntimeStatus = Schema.Struct({
  revision: NonNegativeInt,
  phase: Schema.Literals(["missing", "ready", "incompatible", "changing", "host-unsupported"]),
  activeVersion: Schema.NullOr(WsOmpVersion),
  previousVersion: Schema.NullOr(WsOmpVersion),
  canInstall: Schema.Boolean,
  canUpdate: Schema.Boolean,
  canRollback: Schema.Boolean,
  canDeactivate: Schema.Boolean,
  deactivateBlockedReason: Schema.NullOr(WsOmpRuntimeDeactivateBlockedReason),
  managedCapabilitySupported: Schema.Boolean,
  reason: Schema.NullOr(
    Schema.Literals([
      "missing",
      "incompatible-runtime",
      "busy",
      "changing",
      "host-unsupported",
      "receipt-invalid",
    ]),
  ),
  message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
});
export type WsOmpRuntimeStatus = typeof WsOmpRuntimeStatus.Type;

export const OMP_GATEWAY_SCHEMAS = {
  AccountSnapshot: OmpGatewayAccountSnapshot,
  ParentFrame: OmpGatewayParentFrame,
  ChildFrame: OmpGatewayChildFrame,
  TerminalOutcome: OmpGatewayTerminalOutcome,
  RuntimeStatus: WsOmpRuntimeStatus,
} as const;

const decodeParentFrameUnknown = Schema.decodeUnknownSync(OmpGatewayParentFrame, {
  onExcessProperty: "error",
});
const decodeChildFrameUnknown = Schema.decodeUnknownSync(OmpGatewayChildFrame, {
  onExcessProperty: "error",
});
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type GatewayFrameCodecError =
  | { readonly reason: "frame-too-large"; readonly bytes: number; readonly maxBytes: number }
  | { readonly reason: "invalid-utf8" }
  | { readonly reason: "invalid-json" }
  | { readonly reason: "invalid-frame" };

function frameByteLimitForParent(frame: OmpGatewayParentFrame): number {
  return frame.type === "exchange.start"
    ? OMP_GATEWAY_PROTOCOL.maxFrameBytes
    : OMP_GATEWAY_PROTOCOL.maxControlFrameBytes;
}

function frameByteLimitForChild(frame: OmpGatewayChildFrame): number {
  if (frame.type === "exchange.json") return OMP_GATEWAY_PROTOCOL.maxFrameBytes;
  if (frame.type === "exchange.sse") return OMP_GATEWAY_PROTOCOL.maxSseEventBytes;
  return OMP_GATEWAY_PROTOCOL.maxControlFrameBytes;
}

function parseBoundedJsonLine(bytes: Uint8Array): Result.Result<unknown, GatewayFrameCodecError> {
  if (bytes.byteLength > OMP_GATEWAY_PROTOCOL.maxFrameBytes) {
    return Result.fail({
      reason: "frame-too-large",
      bytes: bytes.byteLength,
      maxBytes: OMP_GATEWAY_PROTOCOL.maxFrameBytes,
    });
  }
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return Result.fail({ reason: "invalid-utf8" });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return Result.fail({ reason: "invalid-json" });
  }
  return Result.succeed(parsed);
}

export function encodeGatewayParentFrame(
  frame: OmpGatewayParentFrame,
): Result.Result<Uint8Array, GatewayFrameCodecError> {
  let validated: OmpGatewayParentFrame;
  try {
    validated = decodeParentFrameUnknown(frame);
  } catch {
    return Result.fail({ reason: "invalid-frame" });
  }
  if (
    validated.type === "auth.start" &&
    ((validated.mode === "local-callback" &&
      validated.callbackPort !== OMP_GATEWAY_PROTOCOL.oauthCallbackPort) ||
      (validated.mode === "manual-only" && validated.callbackPort !== undefined))
  ) {
    return Result.fail({ reason: "invalid-frame" });
  }
  if (validated.type === "exchange.start") {
    const bodyBytes = utf8Encoder.encode(encodeUnknownJson(validated.body)).byteLength;
    if (bodyBytes > OMP_GATEWAY_PROTOCOL.maxExchangeRequestBytes) {
      return Result.fail({
        reason: "frame-too-large",
        bytes: bodyBytes,
        maxBytes: OMP_GATEWAY_PROTOCOL.maxExchangeRequestBytes,
      });
    }
  }
  const encoded = utf8Encoder.encode(`${encodeUnknownJson(validated)}\n`);
  const limit = frameByteLimitForParent(validated);
  if (encoded.byteLength - 1 > limit) {
    return Result.fail({
      reason: "frame-too-large",
      bytes: encoded.byteLength - 1,
      maxBytes: limit,
    });
  }
  return Result.succeed(encoded);
}

export function decodeGatewayChildFrame(
  bytes: Uint8Array,
): Result.Result<OmpGatewayChildFrame, GatewayFrameCodecError> {
  const parsed = parseBoundedJsonLine(bytes);
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
  let frame: OmpGatewayChildFrame;
  try {
    frame = decodeChildFrameUnknown(parsed.success);
  } catch {
    return Result.fail({ reason: "invalid-frame" });
  }
  const limit = frameByteLimitForChild(frame);
  if (bytes.byteLength > limit) {
    return Result.fail({ reason: "frame-too-large", bytes: bytes.byteLength, maxBytes: limit });
  }
  if (frame.type === "exchange.json") {
    const bodyBytes = utf8Encoder.encode(encodeUnknownJson(frame.body)).byteLength;
    if (bodyBytes > OMP_GATEWAY_PROTOCOL.maxExchangeResponseBytes) {
      return Result.fail({
        reason: "frame-too-large",
        bytes: bodyBytes,
        maxBytes: OMP_GATEWAY_PROTOCOL.maxExchangeResponseBytes,
      });
    }
  }
  return Result.succeed(frame);
}

export type ManagedAuthorizeUrlResult =
  | { readonly ok: true; readonly url: string; readonly state: string }
  | { readonly ok: false; readonly reason: "invalid-authorize-url" };

export function validateManagedOAuthAuthorizeUrl(rawUrl: string): ManagedAuthorizeUrlResult {
  if (rawUrl.length > 8_192 || /[\x00-\x20\x7f]/.test(rawUrl)) {
    return { ok: false, reason: "invalid-authorize-url" };
  }
  const parsed = URL.parse(rawUrl);
  if (
    parsed === null ||
    parsed.origin !== OMP_GATEWAY_PROTOCOL.oauthAuthorizeOrigin ||
    parsed.pathname !== OMP_GATEWAY_PROTOCOL.oauthAuthorizePath ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    return { ok: false, reason: "invalid-authorize-url" };
  }
  const states = parsed.searchParams.getAll("state");
  const redirectUris = parsed.searchParams.getAll("redirect_uri");
  const challenges = parsed.searchParams.getAll("code_challenge");
  const challengeMethods = parsed.searchParams.getAll("code_challenge_method");
  const state = states[0];
  if (
    states.length !== 1 ||
    state === undefined ||
    state.length === 0 ||
    state.length > 1_024 ||
    /[\x00-\x20\x7f#]/.test(state) ||
    redirectUris.length !== 1 ||
    redirectUris[0] !== OMP_GATEWAY_PROTOCOL.oauthRedirectUri ||
    challenges.length !== 1 ||
    (challenges[0]?.length ?? 0) === 0 ||
    challengeMethods.length !== 1 ||
    challengeMethods[0] !== "S256" ||
    parsed.searchParams.has("code_verifier")
  ) {
    return { ok: false, reason: "invalid-authorize-url" };
  }
  return { ok: true, url: rawUrl, state };
}

export type ParsedManagedOAuthCallbackInput =
  | {
      readonly ok: true;
      readonly form: "url" | "code-hash-state" | "bare-code";
      readonly code: string;
      readonly state: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "empty" | "invalid-target" | "invalid-callback" | "state-mismatch";
    };

function isValidOAuthCode(code: string): boolean {
  return code.length > 0 && code.length <= 4_096 && !/[\x00-\x20\x7f#]/.test(code);
}

function isValidOAuthState(state: string): boolean {
  return state.length > 0 && state.length <= 1_024 && !/[\x00-\x20\x7f#]/.test(state);
}

// Parse once and reject '#' in decoded code, empty 'code#', or extra '#' per design addendum P3-1.
export function parseManagedOAuthCallbackInput(
  rawInput: string,
  expectedState: string,
): ParsedManagedOAuthCallbackInput {
  const value = rawInput.trim();
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (value.length > 16_384 || /[\x00-\x20\x7f]/.test(value)) {
    return { ok: false, reason: "invalid-callback" };
  }

  if (value.includes("://") || /^https?:/i.test(value)) {
    const parsed = URL.parse(value);
    if (
      parsed === null ||
      parsed.protocol !== "http:" ||
      parsed.hostname !== "localhost" ||
      parsed.port !== String(OMP_GATEWAY_PROTOCOL.oauthCallbackPort) ||
      parsed.pathname !== OMP_GATEWAY_PROTOCOL.oauthCallbackPath ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return { ok: false, reason: "invalid-target" };
    }
    if (parsed.hash !== "") return { ok: false, reason: "invalid-callback" };
    const codes = parsed.searchParams.getAll("code");
    const states = parsed.searchParams.getAll("state");
    const code = codes[0];
    const state = states[0];
    if (codes.length !== 1 || states.length !== 1 || code === undefined || state === undefined) {
      return { ok: false, reason: "invalid-callback" };
    }
    if (!isValidOAuthCode(code) || !isValidOAuthState(state)) {
      return { ok: false, reason: "invalid-callback" };
    }
    if (state !== expectedState) {
      return { ok: false, reason: "state-mismatch" };
    }
    return { ok: true, form: "url", code, state };
  }

  if (value.startsWith("?") || value.includes("=") || value.includes("&")) {
    return { ok: false, reason: "invalid-callback" };
  }

  const firstHash = value.indexOf("#");
  if (firstHash >= 0) {
    if (value.indexOf("#", firstHash + 1) >= 0) {
      return { ok: false, reason: "invalid-callback" };
    }
    const code = value.slice(0, firstHash);
    const state = value.slice(firstHash + 1);
    if (!isValidOAuthCode(code) || !isValidOAuthState(state)) {
      return { ok: false, reason: "invalid-callback" };
    }
    if (state !== expectedState) {
      return { ok: false, reason: "state-mismatch" };
    }
    return { ok: true, form: "code-hash-state", code, state };
  }

  if (!isValidOAuthCode(value)) {
    return { ok: false, reason: "invalid-callback" };
  }
  return { ok: true, form: "bare-code", code: value, state: null };
}

export function estimateOmpGrantExpiresAt(authorizedAtIso: string | null): string | null {
  if (authorizedAtIso === null) return null;
  const parsed = DateTime.make(authorizedAtIso);
  if (Option.isNone(parsed)) return null;
  return DateTime.formatIso(
    DateTime.makeUnsafe(
      DateTime.toEpochMillis(parsed.value) + OMP_GATEWAY_PROTOCOL.grantEstimatedTtlMs,
    ),
  );
}
