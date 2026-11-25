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
  startupTimeoutMs: 15_000,
  controlTimeoutMs: 15_000,
  cancelTerminalDeadlineMs: 15_000,
  drainTimeoutMs: 15_000,
  headerDeadlineMs: 30_000,
  idleDeadlineMs: 120_000,
  authNetworkDeadlineMs: 30_000,
  interactiveAuthDeadlineMs: 300_000,
  parentLossExitDeadlineMs: 5_000,
  stdoutWriteDeadlineMs: 15_000,
  terminationGraceMs: 1_000,
  grantEstimatedTtlMs: 30 * 24 * 60 * 60 * 1000,
  maxControlFrameBytes: 64 * 1024,
  maxSseEventBytes: 256 * 1024,
  maxExchangeRequestBytes: 4 * 1024 * 1024,
  maxExchangeResponseBytes: 4 * 1024 * 1024,
  maxFrameBytes: 4 * 1024 * 1024 + 64 * 1024,
  maxJsonDepth: 64,
  maxJsonTokens: 100_000,
  maxConcurrentExchanges: 4,
  maxPendingControls: 16,
  maxQueuedOutboundFrames: 64,
  maxAuthFlowEvents: 32,
  defaultInitialCredits: 16,
  maxCredits: 256,
  privateProfileSubpath: "model-gateway-private/claude-omp",
  profileLeaseFileName: "profile.lock",
  childPidRecordFileName: "managed-child.pid.json",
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
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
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

const OmpGatewayTerminalOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("completed"),
    stopReason: Schema.Literals(["end-turn", "tool-calls", "stop-sequence", "pause", "compaction"]),
    usage: Schema.optionalKey(OmpGatewayUsage),
  }),
  Schema.Struct({
    status: Schema.Literal("incomplete"),
    stopReason: Schema.Literals(["max-output-tokens", "context-length", "pause", "compaction"]),
    usage: Schema.optionalKey(OmpGatewayUsage),
  }),
  Schema.Struct({
    status: Schema.Literal("cancelled"),
    stopReason: Schema.Literal("cancelled"),
    usage: Schema.optionalKey(OmpGatewayUsage),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    stopReason: Schema.Literal("error"),
    usage: Schema.optionalKey(OmpGatewayUsage),
  }),
]);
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
    allowedModels: Schema.Tuple([TargetModel]),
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
    status: Schema.Literal(200),
    contentType: Schema.Literals(["application/json", "text/event-stream"]),
    attestedModel: TargetModel,
    credentialGeneration: PositiveInt,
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
  receiptIdentity: Sha256Hex,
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
      "deactivation-incomplete",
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
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type GatewayFrameCodecError =
  | { readonly reason: "frame-too-large"; readonly bytes: number; readonly maxBytes: number }
  | { readonly reason: "invalid-utf8" }
  | { readonly reason: "invalid-json" }
  | { readonly reason: "incompatible-protocol" }
  | { readonly reason: "incompatible-profile-format" }
  | { readonly reason: "invalid-frame" };

export function isValidAccountSnapshot(account: OmpGatewayAccountSnapshot): boolean {
  const authorizedMs = account.authorizedAt === null ? null : DateTime.make(account.authorizedAt);
  const expiresMs =
    account.estimatedExpiresAt === null ? null : DateTime.make(account.estimatedExpiresAt);
  if (authorizedMs !== null && Option.isNone(authorizedMs)) return false;
  if (expiresMs !== null && Option.isNone(expiresMs)) return false;
  if (account.authorizedAt === null && account.estimatedExpiresAt !== null) return false;
  if (
    authorizedMs !== null &&
    expiresMs !== null &&
    Option.isSome(authorizedMs) &&
    Option.isSome(expiresMs) &&
    DateTime.toEpochMillis(expiresMs.value) < DateTime.toEpochMillis(authorizedMs.value)
  ) {
    return false;
  }

  switch (account.state) {
    case "signed-out":
      return (
        account.accountLabel === null &&
        account.lineageTag === null &&
        account.authorizedAt === null &&
        account.estimatedExpiresAt === null &&
        account.invalidatedReason === null &&
        account.refresherActive === false
      );
    case "signed-in":
    case "transient-error":
      return (
        account.credentialGeneration >= 1 &&
        account.lineageTag !== null &&
        account.invalidatedReason === null
      );
    case "expired":
      return (
        account.credentialGeneration >= 1 &&
        account.lineageTag !== null &&
        account.invalidatedReason === null &&
        account.refresherActive === false
      );
    case "invalidated":
      return (
        account.credentialGeneration >= 1 &&
        account.lineageTag !== null &&
        account.invalidatedReason !== null &&
        account.refresherActive === false
      );
  }
}

export type OmpGatewayAccountTransitionSource =
  | "ready"
  | "status.result"
  | "account.updated"
  | "auth.completed"
  | "auth.sign_out_result"
  | "exchange.error";

export function validateAccountTransition(
  prev: OmpGatewayAccountSnapshot,
  next: OmpGatewayAccountSnapshot,
  source: OmpGatewayAccountTransitionSource,
): boolean {
  if (!isValidAccountSnapshot(next)) return false;
  if (next.credentialGeneration < prev.credentialGeneration) return false;
  if (next.credentialGeneration === prev.credentialGeneration) {
    if (next.lineageTag !== prev.lineageTag) return false;
    if (next.state !== prev.state) {
      const allowedEqualFlip =
        (prev.state === "signed-in" && next.state === "transient-error") ||
        (prev.state === "transient-error" && next.state === "signed-in");
      if (!allowedEqualFlip) return false;
    }
  }
  if (source === "auth.completed") {
    if (
      next.state !== "signed-in" ||
      next.lineageTag === null ||
      next.credentialGeneration <= prev.credentialGeneration
    ) {
      return false;
    }
  }
  if (source === "auth.sign_out_result") {
    if (next.state !== "signed-out") return false;
    if (prev.state !== "signed-out" && next.credentialGeneration <= prev.credentialGeneration) {
      return false;
    }
  }
  return true;
}

function isValidUsage(usage: OmpGatewayUsage | undefined): boolean {
  if (usage === undefined) return true;
  if (usage.cachedInputTokens !== undefined) {
    if (usage.inputTokens === undefined || usage.cachedInputTokens > usage.inputTokens) {
      return false;
    }
  }
  return true;
}

function readJsonString(
  text: string,
  start: number,
): { readonly value: string; readonly next: number } | null {
  let i = start + 1;
  let segmentStart = i;
  let out = "";
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      out += text.slice(segmentStart, i);
      return { value: out, next: i + 1 };
    }
    if (code < 0x20) return null;
    if (code === 0x5c) {
      out += text.slice(segmentStart, i);
      i += 1;
      if (i >= text.length) return null;
      const esc = text.charCodeAt(i);
      if (esc === 0x22) out += '"';
      else if (esc === 0x5c) out += "\\";
      else if (esc === 0x2f) out += "/";
      else if (esc === 0x62) out += "\b";
      else if (esc === 0x66) out += "\f";
      else if (esc === 0x6e) out += "\n";
      else if (esc === 0x72) out += "\r";
      else if (esc === 0x74) out += "\t";
      else if (esc === 0x75) {
        if (i + 4 >= text.length) return null;
        const hex = text.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
      } else {
        return null;
      }
      i += 1;
      segmentStart = i;
      continue;
    }
    i += 1;
  }
  return null;
}

function validateStrictJsonObject(text: string): "ok" | "invalid-json" | "invalid-frame" {
  type Container =
    | {
        readonly kind: "object";
        readonly keys: Set<string>;
        state: "key-or-end" | "key" | "colon" | "value" | "comma-or-end";
      }
    | {
        readonly kind: "array";
        state: "value-or-end" | "value" | "comma-or-end";
      };

  const skipWs = (idx: number): number => {
    let i = idx;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09) i += 1;
      else break;
    }
    return i;
  };

  let i = skipWs(0);
  if (i >= text.length) return "invalid-json";
  if (text.charCodeAt(i) !== 0x7b) {
    try {
      JSON.parse(text);
      return "invalid-frame";
    } catch {
      return "invalid-json";
    }
  }

  const stack: Array<Container> = [
    { kind: "object", keys: new Set<string>(), state: "key-or-end" },
  ];
  let tokens = 1;
  i += 1;

  const completeValue = (): boolean => {
    if (stack.length === 0) return true;
    const top = stack[stack.length - 1]!;
    if (top.kind === "object") {
      if (top.state !== "value") return false;
      top.state = "comma-or-end";
      return true;
    }
    if (top.state !== "value" && top.state !== "value-or-end") return false;
    top.state = "comma-or-end";
    return true;
  };

  while (stack.length > 0) {
    i = skipWs(i);
    if (i >= text.length) return "invalid-json";
    const top = stack[stack.length - 1]!;
    const ch = text.charCodeAt(i);

    if (top.kind === "object" && (top.state === "key-or-end" || top.state === "key")) {
      if (ch === 0x7d) {
        if (top.state === "key") return "invalid-json";
        tokens += 1;
        if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
        i += 1;
        stack.pop();
        if (!completeValue()) return "invalid-json";
        continue;
      }
      if (ch !== 0x22) return "invalid-json";
      const key = readJsonString(text, i);
      if (key === null) return "invalid-json";
      tokens += 1;
      if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
      if (top.keys.has(key.value)) return "invalid-frame";
      top.keys.add(key.value);
      top.state = "colon";
      i = key.next;
      continue;
    }

    if (top.kind === "object" && top.state === "colon") {
      if (ch !== 0x3a) return "invalid-json";
      tokens += 1;
      if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
      top.state = "value";
      i += 1;
      continue;
    }

    if (top.state === "comma-or-end") {
      if (ch === 0x2c) {
        tokens += 1;
        if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
        top.state = top.kind === "object" ? "key" : "value";
        i += 1;
        continue;
      }
      if ((top.kind === "object" && ch === 0x7d) || (top.kind === "array" && ch === 0x5d)) {
        tokens += 1;
        if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
        i += 1;
        stack.pop();
        if (!completeValue()) return "invalid-json";
        continue;
      }
      return "invalid-json";
    }

    if (top.kind === "array" && top.state === "value-or-end" && ch === 0x5d) {
      tokens += 1;
      if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
      i += 1;
      stack.pop();
      if (!completeValue()) return "invalid-json";
      continue;
    }

    // Parse a JSON value.
    tokens += 1;
    if (tokens > OMP_GATEWAY_PROTOCOL.maxJsonTokens) return "invalid-frame";
    if (ch === 0x7b) {
      if (stack.length >= OMP_GATEWAY_PROTOCOL.maxJsonDepth) return "invalid-frame";
      stack.push({ kind: "object", keys: new Set<string>(), state: "key-or-end" });
      i += 1;
    } else if (ch === 0x5b) {
      if (stack.length >= OMP_GATEWAY_PROTOCOL.maxJsonDepth) return "invalid-frame";
      stack.push({ kind: "array", state: "value-or-end" });
      i += 1;
    } else if (ch === 0x22) {
      const str = readJsonString(text, i);
      if (str === null) return "invalid-json";
      i = str.next;
      if (!completeValue()) return "invalid-json";
    } else if (ch === 0x74 && text.startsWith("true", i)) {
      i += 4;
      if (!completeValue()) return "invalid-json";
    } else if (ch === 0x66 && text.startsWith("false", i)) {
      i += 5;
      if (!completeValue()) return "invalid-json";
    } else if (ch === 0x6e && text.startsWith("null", i)) {
      i += 4;
      if (!completeValue()) return "invalid-json";
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      let end = i;
      while (end < text.length) {
        const c = text.charCodeAt(end);
        if (
          (c >= 0x30 && c <= 0x39) ||
          c === 0x2d ||
          c === 0x2b ||
          c === 0x2e ||
          c === 0x65 ||
          c === 0x45
        ) {
          end += 1;
        } else {
          break;
        }
      }
      i = end;
      if (!completeValue()) return "invalid-json";
    } else {
      return "invalid-json";
    }
  }

  i = skipWs(i);
  return i === text.length ? "ok" : "invalid-json";
}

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

function parseBoundedJsonLine(
  bytes: Uint8Array,
): Result.Result<Record<string, unknown>, GatewayFrameCodecError> {
  if (bytes.byteLength === 0) {
    return Result.fail({ reason: "invalid-frame" });
  }
  if (bytes.byteLength > OMP_GATEWAY_PROTOCOL.maxFrameBytes) {
    return Result.fail({
      reason: "frame-too-large",
      bytes: bytes.byteLength,
      maxBytes: OMP_GATEWAY_PROTOCOL.maxFrameBytes,
    });
  }
  // Reject UTF-8 BOM and any raw CR bytes (bare CR or CRLF) per normative framing rules.
  if (
    (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
    bytes.includes(0x0d)
  ) {
    return Result.fail({ reason: "invalid-frame" });
  }
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return Result.fail({ reason: "invalid-utf8" });
  }
  const structural = validateStrictJsonObject(text);
  if (structural !== "ok") {
    return Result.fail({ reason: structural });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return Result.fail({ reason: "invalid-json" });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return Result.fail({ reason: "invalid-frame" });
  }
  return Result.succeed(parsed as Record<string, unknown>);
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
    if (
      validated.body.model !== OMP_GATEWAY_PROTOCOL.targetModel ||
      validated.body.store !== false ||
      validated.body.stream !== validated.stream
    ) {
      return Result.fail({ reason: "invalid-frame" });
    }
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
  const raw = parsed.success;
  // Distinguish version/capability/model incompatibility on `ready` from generic schema errors.
  if (raw.type === "ready") {
    if (
      typeof raw.protocolVersion === "number" &&
      Number.isInteger(raw.protocolVersion) &&
      raw.protocolVersion !== OMP_GATEWAY_PROTOCOL.protocolVersion
    ) {
      return Result.fail({ reason: "incompatible-protocol" });
    }
    if (
      typeof raw.profileFormatVersion === "number" &&
      Number.isInteger(raw.profileFormatVersion) &&
      raw.profileFormatVersion !== OMP_GATEWAY_PROTOCOL.profileFormatVersion
    ) {
      return Result.fail({ reason: "incompatible-profile-format" });
    }
    if (typeof raw.capability === "string" && raw.capability !== OMP_GATEWAY_PROTOCOL.capability) {
      return Result.fail({ reason: "incompatible-protocol" });
    }
    if (
      Array.isArray(raw.allowedModels) &&
      (raw.allowedModels.length !== 1 || raw.allowedModels[0] !== OMP_GATEWAY_PROTOCOL.targetModel)
    ) {
      return Result.fail({ reason: "incompatible-protocol" });
    }
  }
  let frame: OmpGatewayChildFrame;
  try {
    frame = decodeChildFrameUnknown(raw);
  } catch {
    return Result.fail({ reason: "invalid-frame" });
  }
  const limit = frameByteLimitForChild(frame);
  if (bytes.byteLength > limit) {
    return Result.fail({ reason: "frame-too-large", bytes: bytes.byteLength, maxBytes: limit });
  }
  if (
    (frame.type === "ready" ||
      frame.type === "status.result" ||
      frame.type === "account.updated" ||
      frame.type === "auth.completed" ||
      frame.type === "auth.sign_out_result") &&
    !isValidAccountSnapshot(frame.account)
  ) {
    return Result.fail({ reason: "invalid-frame" });
  }
  if (
    frame.type === "exchange.error" &&
    frame.account !== undefined &&
    !isValidAccountSnapshot(frame.account)
  ) {
    return Result.fail({ reason: "invalid-frame" });
  }
  if (
    frame.type === "auth.manual_input_result" &&
    ((frame.accepted && frame.reason !== undefined) ||
      (!frame.accepted && frame.reason === undefined))
  ) {
    return Result.fail({ reason: "invalid-frame" });
  }
  if (
    (frame.type === "exchange.json" || frame.type === "exchange.end") &&
    !isValidUsage(frame.terminal.usage)
  ) {
    return Result.fail({ reason: "invalid-frame" });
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
  const entries = [...parsed.searchParams.entries()];
  if (entries.length > 16) {
    return { ok: false, reason: "invalid-authorize-url" };
  }
  for (const [key, value] of entries) {
    if (
      !/^[A-Za-z0-9_.-]{1,64}$/.test(key) ||
      value.length > 1_024 ||
      key === "code_verifier" ||
      key === "client_secret" ||
      key === "access_token" ||
      key === "refresh_token"
    ) {
      return { ok: false, reason: "invalid-authorize-url" };
    }
  }
  const states = parsed.searchParams.getAll("state");
  const redirectUris = parsed.searchParams.getAll("redirect_uri");
  const challenges = parsed.searchParams.getAll("code_challenge");
  const challengeMethods = parsed.searchParams.getAll("code_challenge_method");
  const responseTypes = parsed.searchParams.getAll("response_type");
  const state = states[0];
  const challenge = challenges[0];
  if (
    states.length !== 1 ||
    state === undefined ||
    state.length === 0 ||
    state.length > 1_024 ||
    /[\x00-\x20\x7f#]/.test(state) ||
    redirectUris.length !== 1 ||
    redirectUris[0] !== OMP_GATEWAY_PROTOCOL.oauthRedirectUri ||
    challenges.length !== 1 ||
    challenge === undefined ||
    !/^[A-Za-z0-9._~-]{1,256}$/.test(challenge) ||
    challengeMethods.length !== 1 ||
    challengeMethods[0] !== "S256" ||
    (responseTypes.length > 0 && (responseTypes.length !== 1 || responseTypes[0] !== "code"))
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
