// @effect-diagnostics nodeBuiltinImport:off -- Contract matrix guard reads repository test files to prevent rule-to-test drift.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import fixture from "./fixtures/gateway-protocol.json" with { type: "json" };
import {
  OMP_GATEWAY_PROTOCOL,
  OMP_GATEWAY_SCHEMAS,
  buildManagedOmpGatewayArgs,
  decodeGatewayChildFrame,
  encodeGatewayParentFrame,
  estimateOmpGrantExpiresAt,
  parseManagedOAuthCallbackInput,
  validateAccountTransition,
  validateManagedOAuthAuthorizeUrl,
  type OmpGatewayAccountSnapshot,
  type OmpGatewayParentFrame,
} from "./gatewayProtocol.ts";

const encoder = new TextEncoder();

it("round-trips every shared parent, child, and safe owner runtime status fixture", () => {
  // Enforces: [R-LAUNCH-1] [R-DEADLINE-11]
  for (const frame of Object.values(fixture.parentFrames)) {
    const encoded = encodeGatewayParentFrame(frame as OmpGatewayParentFrame);
    expect(Result.isSuccess(encoded)).toBe(true);
    if (Result.isSuccess(encoded)) {
      expect(encoded.success.at(-1)).toBe(0x0a);
    }
  }

  for (const frame of Object.values(fixture.childFrames)) {
    const decoded = decodeGatewayChildFrame(encoder.encode(JSON.stringify(frame)));
    expect(decoded).toEqual(Result.succeed(frame));
  }

  const decodeStatus = Schema.decodeUnknownSync(OMP_GATEWAY_SCHEMAS.RuntimeStatus, {
    onExcessProperty: "error",
  });
  for (const status of Object.values(fixture.ownerRuntimeStatuses)) {
    expect(decodeStatus(status)).toEqual(status);
  }

  expect(buildManagedOmpGatewayArgs("/private/profile")).toEqual([
    "auth-gateway",
    "managed",
    "--protocol-version",
    "1",
    "--profile-dir",
    "/private/profile",
  ]);
  expect(estimateOmpGrantExpiresAt("2026-11-01T00:00:00.000Z")).toBe("2026-12-01T00:00:00.000Z");
  expect(estimateOmpGrantExpiresAt(null)).toBeNull();
});

it("rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations", () => {
  // Enforces: [R-FRAME-2] [R-FRAME-3] [R-FRAME-5] [R-FRAME-6] [R-FRAME-7] [R-DEADLINE-7] [R-ACCT-1] [R-AUTH-2] [R-AUTH-5] [R-EXCH-2] [R-EXCH-3] [R-EXCH-5] [R-EXCH-8]
  expect(decodeGatewayChildFrame(new Uint8Array([0xff, 0xfe]))).toEqual(
    Result.fail({ reason: "invalid-utf8" }),
  );
  expect(decodeGatewayChildFrame(encoder.encode("{"))).toEqual(
    Result.fail({ reason: "invalid-json" }),
  );
  // Empty line, UTF-8 BOM, raw CR (bare or CRLF), and duplicate keys (raw or escaped) are forbidden.
  expect(decodeGatewayChildFrame(new Uint8Array(0))).toEqual(
    Result.fail({ reason: "invalid-frame" }),
  );
  expect(
    decodeGatewayChildFrame(
      new Uint8Array([
        0xef,
        0xbb,
        0xbf,
        ...encoder.encode(JSON.stringify(fixture.childFrames.drainAck)),
      ]),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(encoder.encode(`${JSON.stringify(fixture.childFrames.drainAck)}\r`)),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        '{"type":"startup_error","childGeneration":99,"childGeneration":1,"code":"startup-failed"}',
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        '{"type":"startup_error","childGeneration":1,"\\u0063ode":"profile-corrupt","code":"startup-failed"}',
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        '{"type":"exchange.end","childGeneration":1,"exchangeId":"ex-1","attestedModel":"anthropic/claude-opus-5-5","terminal":{"status":"completed","status":"failed","stopReason":"end-turn"}}',
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  // Deep JSON (> maxJsonDepth) and excessive JSON tokens (> maxJsonTokens) rejected before parse.
  const deepJson = `${'{"a":'.repeat(70)}1${"}".repeat(70)}`;
  expect(decodeGatewayChildFrame(encoder.encode(deepJson))).toEqual(
    Result.fail({ reason: "invalid-frame" }),
  );
  const manyTokensJson = `{"type":"exchange.json","data":[${"1,".repeat(50_005)}1]}`;
  expect(decodeGatewayChildFrame(encoder.encode(manyTokensJson))).toEqual(
    Result.fail({ reason: "invalid-frame" }),
  );

  // [R-FRAME-2] Literal U+2028 and U+2029 inside JSON strings are NOT frame delimiters.
  const unicodeSepFrame = {
    ...fixture.childFrames.exchangeJson,
    body: {
      ...fixture.childFrames.exchangeJson.body,
      note: "line\u2028sep\u2029kept",
    },
  };
  expect(decodeGatewayChildFrame(encoder.encode(JSON.stringify(unicodeSepFrame)))).toEqual(
    Result.succeed(unicodeSepFrame),
  );

  // [R-DEADLINE-7] auth.start timeoutMs must stay within 1_000..300_000 ms.
  expect(
    encodeGatewayParentFrame({
      type: "auth.start",
      childGeneration: 1,
      requestId: "req-timeout-low",
      flowId: "flow-timeout-low",
      mode: "manual-only",
      timeoutMs: 999,
    }),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    encodeGatewayParentFrame({
      type: "auth.start",
      childGeneration: 1,
      requestId: "req-timeout-high",
      flowId: "flow-timeout-high",
      mode: "manual-only",
      timeoutMs: 300_001,
    }),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  // allowedModels must be exact singleton ["anthropic/claude-opus-5-5"].
  const duplicateAllowedModels = encoder.encode(
    JSON.stringify({
      ...fixture.childFrames.readySignedOut,
      allowedModels: [OMP_GATEWAY_PROTOCOL.targetModel, OMP_GATEWAY_PROTOCOL.targetModel],
    }),
  );
  expect(decodeGatewayChildFrame(duplicateAllowedModels)).toEqual(
    Result.fail({ reason: "incompatible-protocol" }),
  );

  // Incompatible ready protocolVersion and profileFormatVersion report typed compatibility errors.
  expect(
    decodeGatewayChildFrame(
      encoder.encode(JSON.stringify({ ...fixture.childFrames.readySignedOut, protocolVersion: 2 })),
    ),
  ).toEqual(Result.fail({ reason: "incompatible-protocol" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({ ...fixture.childFrames.readySignedOut, profileFormatVersion: 2 }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "incompatible-profile-format" }));

  // Illegal terminal (status, stopReason) pairings and usage cache-subset violations.
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeEnd,
          terminal: { status: "completed", stopReason: "cancelled" },
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeEnd,
          terminal: { status: "incomplete", stopReason: "end-turn" },
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeEnd,
          terminal: {
            status: "completed",
            stopReason: "end-turn",
            usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 6 },
          },
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeEnd,
          terminal: {
            status: "completed",
            stopReason: "end-turn",
            usage: { outputTokens: 2, cachedInputTokens: 1 },
          },
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  // Non-200 status on exchange.headers is forbidden (must use exchange.error).
  expect(
    decodeGatewayChildFrame(
      encoder.encode(JSON.stringify({ ...fixture.childFrames.exchangeHeadersSse, status: 429 })),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  // Contradictory account snapshots are rejected.
  const badAccounts = [
    { ...fixture.childFrames.statusResultSignedIn.account, credentialGeneration: 0 },
    { ...fixture.childFrames.statusResultSignedIn.account, lineageTag: null },
    { ...fixture.childFrames.statusResultSignedIn.account, invalidatedReason: "denied" },
    { ...fixture.childFrames.readySignedOut.account, lineageTag: "leaked" },
    { ...fixture.childFrames.readySignedOut.account, refresherActive: true },
    { ...fixture.childFrames.accountUpdatedInvalidated.account, invalidatedReason: null },
    { ...fixture.childFrames.accountUpdatedInvalidated.account, refresherActive: true },
  ];
  for (const badAccount of badAccounts) {
    expect(
      decodeGatewayChildFrame(
        encoder.encode(
          JSON.stringify({ ...fixture.childFrames.statusResultSignedIn, account: badAccount }),
        ),
      ),
    ).toEqual(Result.fail({ reason: "invalid-frame" }));
  }

  // Illegal auth.manual_input_result (accepted, reason) pairs.
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.authManualInputAccepted,
          accepted: true,
          reason: "invalid-code",
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.authManualInputAccepted,
          accepted: false,
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  // exchange.start body must enforce exact targetModel, store:false, and matching stream flag.
  expect(
    encodeGatewayParentFrame({
      ...(fixture.parentFrames.exchangeStartJson as Extract<
        OmpGatewayParentFrame,
        { type: "exchange.start" }
      >),
      body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: true, stream: false },
    }),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    encodeGatewayParentFrame({
      ...(fixture.parentFrames.exchangeStartJson as Extract<
        OmpGatewayParentFrame,
        { type: "exchange.start" }
      >),
      body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
    }),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  // [R-EXCH-8] Responses payload objects and single-event SSE framing; the C1b pipe enforces
  // object/byte/model/store/stream invariants and does NOT clamp or reject max_output_tokens > 16_384
  // (Package C2 owns the 16_384 output ceiling; neither pipe side enforces a 200_000-token context cap).
  const unclampedStart = encodeGatewayParentFrame({
    ...(fixture.parentFrames.exchangeStartJson as Extract<
      OmpGatewayParentFrame,
      { type: "exchange.start" }
    >),
    body: {
      ...fixture.parentFrames.exchangeStartJson.body,
      max_output_tokens: 32_768,
    },
  });
  expect(Result.isSuccess(unclampedStart)).toBe(true);
  if (Result.isSuccess(unclampedStart)) {
    const decodedLine = JSON.parse(new TextDecoder().decode(unclampedStart.success)) as {
      body: { max_output_tokens: number };
    };
    expect(decodedLine.body.max_output_tokens).toBe(32_768);
  }
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeSseDelta,
          event: "Response.Invalid Event",
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeSseDelta,
          data: "event: response.output_text.delta\ndata: {}\n\n",
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
  expect(
    decodeGatewayChildFrame(
      encoder.encode(
        JSON.stringify({
          ...fixture.childFrames.exchangeJson,
          body: ["not-a-responses-object"],
        }),
      ),
    ),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  const oversizedControl = encoder.encode(
    JSON.stringify({
      ...fixture.childFrames.statusResultSignedIn,
      extra: "x".repeat(OMP_GATEWAY_PROTOCOL.maxControlFrameBytes),
    }),
  );
  expect(Result.isFailure(decodeGatewayChildFrame(oversizedControl))).toBe(true);

  const oversizedSse = encoder.encode(
    JSON.stringify({
      ...fixture.childFrames.exchangeSseDelta,
      data: { delta: "x".repeat(OMP_GATEWAY_PROTOCOL.maxSseEventBytes) },
    }),
  );
  expect(decodeGatewayChildFrame(oversizedSse)).toMatchObject({
    _tag: "Failure",
    failure: { reason: "frame-too-large", maxBytes: OMP_GATEWAY_PROTOCOL.maxSseEventBytes },
  });

  const excessField = encoder.encode(
    JSON.stringify({ ...fixture.childFrames.drainAck, unexpected: true }),
  );
  expect(decodeGatewayChildFrame(excessField)).toEqual(Result.fail({ reason: "invalid-frame" }));

  const reasoningUsage = encoder.encode(
    JSON.stringify({
      ...fixture.childFrames.exchangeEnd,
      terminal: {
        status: "completed",
        stopReason: "end-turn",
        usage: { inputTokens: 10, outputTokens: 2, reasoningTokens: 5 },
      },
    }),
  );
  expect(decodeGatewayChildFrame(reasoningUsage)).toEqual(Result.fail({ reason: "invalid-frame" }));

  const wrongModel = encoder.encode(
    JSON.stringify({
      ...fixture.childFrames.exchangeHeadersSse,
      attestedModel: "anthropic/claude-sonnet-4-5",
    }),
  );
  expect(decodeGatewayChildFrame(wrongModel)).toEqual(Result.fail({ reason: "invalid-frame" }));

  expect(
    encodeGatewayParentFrame({
      type: "auth.start",
      childGeneration: 1,
      requestId: "req-bad-mode",
      flowId: "flow-bad-mode",
      mode: "manual-only",
      callbackPort: 54545,
      timeoutMs: 60_000,
    }),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));

  expect(
    encodeGatewayParentFrame({
      type: "auth.start",
      childGeneration: 1,
      requestId: "req-missing-port",
      flowId: "flow-missing-port",
      mode: "local-callback",
      timeoutMs: 60_000,
    }),
  ).toEqual(Result.fail({ reason: "invalid-frame" }));
});

it("validates managed OAuth authorize URLs and enforces P3-1 manual callback parsing", () => {
  // Enforces: [R-AUTH-3] [R-AUTH-5]
  expect(validateManagedOAuthAuthorizeUrl(fixture.oauth.sampleAuthorizeUrl)).toEqual({
    ok: true,
    url: fixture.oauth.sampleAuthorizeUrl,
    state: fixture.oauth.sampleExpectedState,
  });
  expect(
    validateManagedOAuthAuthorizeUrl(
      `${fixture.oauth.sampleAuthorizeUrl}&code_verifier=must-never-appear`,
    ),
  ).toEqual({ ok: false, reason: "invalid-authorize-url" });
  expect(
    validateManagedOAuthAuthorizeUrl(
      "https://evil.example/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=s&code_challenge=c&code_challenge_method=S256",
    ),
  ).toEqual({ ok: false, reason: "invalid-authorize-url" });

  const state = fixture.oauth.sampleExpectedState;
  expect(
    parseManagedOAuthCallbackInput(
      `http://localhost:54545/callback?code=abc123&state=${state}`,
      state,
    ),
  ).toEqual({ ok: true, form: "url", code: "abc123", state });

  expect(parseManagedOAuthCallbackInput(`abc123#${state}`, state)).toEqual({
    ok: true,
    form: "code-hash-state",
    code: "abc123",
    state,
  });

  expect(parseManagedOAuthCallbackInput("abc123", state)).toEqual({
    ok: true,
    form: "bare-code",
    code: "abc123",
    state: null,
  });

  // Addendum P3-1: reject encoded '%23' / '#' in decoded code, empty 'code#', and multiple '#'.
  expect(
    parseManagedOAuthCallbackInput(
      `http://localhost:54545/callback?code=abc%23forged&state=${state}`,
      state,
    ),
  ).toEqual({ ok: false, reason: "invalid-callback" });
  expect(parseManagedOAuthCallbackInput("abc123#", state)).toEqual({
    ok: false,
    reason: "invalid-callback",
  });
  expect(parseManagedOAuthCallbackInput(`abc123#${state}#extra`, state)).toEqual({
    ok: false,
    reason: "invalid-callback",
  });
  expect(parseManagedOAuthCallbackInput("abc123#wrong-state", state)).toEqual({
    ok: false,
    reason: "state-mismatch",
  });
  expect(
    parseManagedOAuthCallbackInput(
      `http://localhost:54545/callback?code=abc123&state=wrong-state`,
      state,
    ),
  ).toEqual({ ok: false, reason: "state-mismatch" });
  expect(
    parseManagedOAuthCallbackInput(
      `http://localhost:54546/callback?code=abc123&state=${state}`,
      state,
    ),
  ).toEqual({ ok: false, reason: "invalid-target" });
  expect(
    parseManagedOAuthCallbackInput(
      `http://localhost:54545/other?code=abc123&state=${state}`,
      state,
    ),
  ).toEqual({ ok: false, reason: "invalid-target" });
  expect(
    parseManagedOAuthCallbackInput(
      `http://localhost:54545/callback?code=a&code=b&state=${state}`,
      state,
    ),
  ).toEqual({ ok: false, reason: "invalid-callback" });
  expect(parseManagedOAuthCallbackInput(`code=abc123&state=${state}`, state)).toEqual({
    ok: false,
    reason: "invalid-callback",
  });
});

it("enforces monotonic credentialGeneration and legal account state transitions", () => {
  // Enforces: [R-ACCT-1] [R-ACCT-3]
  const signedOut0: OmpGatewayAccountSnapshot = {
    credentialGeneration: 0,
    state: "signed-out",
    accountLabel: null,
    lineageTag: null,
    authorizedAt: null,
    estimatedExpiresAt: null,
    invalidatedReason: null,
    refresherActive: false,
  };
  const signedIn2: OmpGatewayAccountSnapshot = {
    credentialGeneration: 2,
    state: "signed-in",
    accountLabel: "fixture@example.invalid",
    lineageTag: "lineage-a",
    authorizedAt: "2026-11-01T00:00:00.000Z",
    estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
    invalidatedReason: null,
    refresherActive: true,
  };
  const transient2: OmpGatewayAccountSnapshot = {
    ...signedIn2,
    state: "transient-error",
  };
  const invalidated3: OmpGatewayAccountSnapshot = {
    ...signedIn2,
    credentialGeneration: 3,
    state: "invalidated",
    invalidatedReason: "token-exchange-failed",
    refresherActive: false,
  };
  const expired3: OmpGatewayAccountSnapshot = {
    ...signedIn2,
    credentialGeneration: 3,
    state: "expired",
    refresherActive: false,
  };
  const signedOut3: OmpGatewayAccountSnapshot = {
    ...signedOut0,
    credentialGeneration: 3,
  };
  const signedIn4: OmpGatewayAccountSnapshot = {
    ...signedIn2,
    credentialGeneration: 4,
    lineageTag: "lineage-b",
  };

  // Allowed transitions.
  expect(validateAccountTransition(signedIn2, signedIn2, "status.result")).toBe(true);
  expect(
    validateAccountTransition(
      signedIn2,
      { ...signedIn2, refresherActive: false },
      "account.updated",
    ),
  ).toBe(true);
  expect(validateAccountTransition(signedIn2, transient2, "account.updated")).toBe(true);
  expect(validateAccountTransition(transient2, signedIn2, "account.updated")).toBe(true);
  expect(validateAccountTransition(signedIn2, invalidated3, "exchange.error")).toBe(true);
  expect(validateAccountTransition(signedIn2, expired3, "account.updated")).toBe(true);
  expect(validateAccountTransition(signedOut0, signedIn2, "auth.completed")).toBe(true);
  expect(validateAccountTransition(invalidated3, signedIn4, "auth.completed")).toBe(true);
  expect(validateAccountTransition(signedIn2, signedOut3, "auth.sign_out_result")).toBe(true);
  expect(validateAccountTransition(signedOut0, signedOut0, "auth.sign_out_result")).toBe(true);

  // Forbidden transitions.
  // 1. Backwards credentialGeneration.
  expect(
    validateAccountTransition(
      signedIn2,
      { ...signedIn2, credentialGeneration: 1 },
      "status.result",
    ),
  ).toBe(false);
  // 2. Lineage change at equal credentialGeneration.
  expect(
    validateAccountTransition(
      signedIn2,
      { ...signedIn2, lineageTag: "lineage-b" },
      "account.updated",
    ),
  ).toBe(false);
  // 3. Entering invalidated/expired/signed-out at equal credentialGeneration.
  expect(
    validateAccountTransition(
      signedIn2,
      { ...invalidated3, credentialGeneration: 2 },
      "exchange.error",
    ),
  ).toBe(false);
  expect(
    validateAccountTransition(
      signedIn2,
      { ...expired3, credentialGeneration: 2 },
      "account.updated",
    ),
  ).toBe(false);
  expect(
    validateAccountTransition(
      signedIn2,
      { ...signedOut0, credentialGeneration: 2 },
      "account.updated",
    ),
  ).toBe(false);
  // 4. Leaving signed-out, invalidated, or expired at equal credentialGeneration.
  expect(
    validateAccountTransition(
      signedOut3,
      { ...signedIn2, credentialGeneration: 3 },
      "account.updated",
    ),
  ).toBe(false);
  expect(
    validateAccountTransition(
      invalidated3,
      { ...signedIn2, credentialGeneration: 3 },
      "account.updated",
    ),
  ).toBe(false);
  expect(
    validateAccountTransition(
      expired3,
      { ...signedIn2, credentialGeneration: 3 },
      "account.updated",
    ),
  ).toBe(false);
  // [R-ACCT-3] Equal-generation allowed list is exhaustive: expired <-> invalidated is forbidden.
  expect(validateAccountTransition(expired3, invalidated3, "account.updated")).toBe(false);
  expect(validateAccountTransition(invalidated3, expired3, "account.updated")).toBe(false);
  // 5. Source-specific rules: auth.completed must produce signed-in with strictly greater gen.
  expect(validateAccountTransition(signedIn2, signedIn2, "auth.completed")).toBe(false);
  expect(validateAccountTransition(signedIn2, invalidated3, "auth.completed")).toBe(false);
  // 6. auth.sign_out_result must produce signed-out and advance gen when leaving non-signed-out.
  expect(validateAccountTransition(signedIn2, signedIn4, "auth.sign_out_result")).toBe(false);
  expect(
    validateAccountTransition(
      signedIn2,
      { ...signedOut0, credentialGeneration: 2 },
      "auth.sign_out_result",
    ),
  ).toBe(false);
});

it("verifies every contract rule maps to an existing enforcing test or child-only obligation", () => {
  const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
  const contractPath =
    process.env.OMP_GATEWAY_CONTRACT_PATH ??
    NodePath.join(import.meta.dirname, "fixtures", "gateway-pipe-contract.md");
  const contractRules = (
    fixture as unknown as {
      readonly contractRules?: {
        readonly allRules: ReadonlyArray<string>;
        readonly t3Enforced: Record<
          string,
          ReadonlyArray<{ readonly file: string; readonly test: string }>
        >;
        readonly childOnly: Record<string, string>;
      };
    }
  ).contractRules;

  expect(contractRules).toBeDefined();
  if (contractRules === undefined) return;

  // Match exact bracketed whole rule IDs so prefix substrings like [R-FRAME-10] cannot satisfy R-FRAME-1.
  const hasWholeRuleTag = (source: string, ruleId: string): boolean =>
    source.includes(`[${ruleId}]`);
  expect(hasWholeRuleTag("// Enforces: [R-FRAME-10]", "R-FRAME-1")).toBe(false);
  expect(
    hasWholeRuleTag("// Enforces: [R-DEADLINE-10] [R-DEADLINE-11] [R-DEADLINE-12]", "R-DEADLINE-1"),
  ).toBe(false);
  expect(hasWholeRuleTag("// Enforces: [R-FRAME-1] [R-FRAME-10]", "R-FRAME-1")).toBe(true);

  // Read the versioned contract markdown file itself and verify every rule ID matches contractRules.
  expect(
    NodeFS.existsSync(contractPath),
    `Versioned pipe contract markdown missing at ${contractPath}`,
  ).toBe(true);
  const contractMarkdown = NodeFS.readFileSync(contractPath, "utf8");
  const section9Start = contractMarkdown.indexOf("## 9.");
  expect(section9Start).toBeGreaterThan(0);
  const normativeBody = contractMarkdown.slice(0, section9Start);

  const contractDefinedRules = new Set<string>();
  for (const match of normativeBody.matchAll(/^\|\s*`(R-[A-Z]+-\d+)`\s*\|/gm)) {
    contractDefinedRules.add(match[1]!);
  }
  for (const match of normativeBody.matchAll(/^-\s+\*\*`(R-[A-Z]+-\d+)`/gm)) {
    contractDefinedRules.add(match[1]!);
  }

  const allRuleSet = new Set(contractRules.allRules);
  expect(allRuleSet.size).toBe(contractRules.allRules.length);
  expect(allRuleSet.size).toBeGreaterThan(0);
  expect([...contractDefinedRules].toSorted()).toEqual([...allRuleSet].toSorted());

  // Every R-*-* rule reference anywhere in the contract must belong to the defined rule set.
  for (const match of contractMarkdown.matchAll(/\bR-[A-Z]+-\d+\b/g)) {
    expect(
      contractDefinedRules.has(match[0]),
      `Contract references undefined rule id ${match[0]}`,
    ).toBe(true);
  }

  // Verify §9.1 and §9.2 tables in the contract match contractRules exactly (preventing table rot).
  const section91Start = contractMarkdown.indexOf("### 9.1");
  const section92Start = contractMarkdown.indexOf("### 9.2");
  const appendixStart = contractMarkdown.indexOf("## Appendix A");
  expect(section91Start).toBeGreaterThan(section9Start);
  expect(section92Start).toBeGreaterThan(section91Start);
  expect(appendixStart).toBeGreaterThan(section92Start);

  const section91Text = contractMarkdown.slice(section91Start, section92Start);
  const section92Text = contractMarkdown.slice(section92Start, appendixStart);
  // Section 9 tables are kept equal to the fixture by this guard, not generated.
  expect(contractMarkdown.slice(section9Start, section91Start).toLowerCase()).not.toContain(
    "generated",
  );
  expect(section91Text.slice(0, section91Text.indexOf("\n")).toLowerCase()).not.toContain(
    "generated",
  );
  expect(section92Text.slice(0, section92Text.indexOf("\n")).toLowerCase()).not.toContain(
    "generated",
  );

  const contractT3Rows: Array<string> = [];
  for (const match of section91Text.matchAll(
    /^\|\s*`(R-[A-Z]+-\d+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|$/gm,
  )) {
    contractT3Rows.push(`${match[1]!}|${match[2]!}|${match[3]!}`);
  }
  const fixtureT3Rows: Array<string> = [];
  for (const ruleId of contractRules.allRules) {
    for (const entry of contractRules.t3Enforced[ruleId] ?? []) {
      fixtureT3Rows.push(`${ruleId}|${entry.file}|${entry.test}`);
    }
  }
  expect(contractT3Rows).toEqual(fixtureT3Rows);

  const parseSection92Rows = (sectionText: string): Array<string> => {
    const rows: Array<string> = [];
    for (const match of sectionText.matchAll(
      /^\|\s*`(R-[A-Z]+-\d+)`\s*\|\s*([^|]+?)\s*\|\s*((?:\\.|[^|\n])+?)\s*\|$/gm,
    )) {
      const ruleId = match[1]!;
      const status = match[2]!.trim();
      const obligation = match[3]!.trim().replaceAll("\\|", "|");
      rows.push(`${ruleId}|${status}|${obligation}`);
    }
    return rows;
  };
  const section92DataLines = section92Text.split("\n").filter((line) => line.startsWith("| `"));
  const contractChildOnlyRows = parseSection92Rows(section92Text);
  expect(contractChildOnlyRows.length).toBe(section92DataLines.length);
  const fixtureChildOnlyRows: Array<string> = [];
  for (const ruleId of contractRules.allRules) {
    const obligation = contractRules.childOnly[ruleId];
    if (obligation === undefined) continue;
    const status =
      (contractRules.t3Enforced[ruleId]?.length ?? 0) > 0
        ? "Two-sided (child half untested)"
        : "Child-only (untested by T3)";
    fixtureChildOnlyRows.push(`${ruleId}|${status}|${obligation}`);
  }
  expect(contractChildOnlyRows).toEqual(fixtureChildOnlyRows);
  // Control (G4): rewriting one §9.2 obligation's text MUST fail exact §9.2 comparison.
  const driftedSection92 = section92Text.replace(
    "Child serializes outbound stdout writes so frames never interleave bytes.",
    "Child MAY interleave stdout writes.",
  );
  expect(driftedSection92).not.toBe(section92Text);
  expect(parseSection92Rows(driftedSection92)).not.toEqual(fixtureChildOnlyRows);

  for (const requiredChildRule of [
    "R-FRAME-2",
    "R-FRAME-3",
    "R-FRAME-4",
    "R-FRAME-5",
    "R-FRAME-6",
    "R-FRAME-7",
    "R-LAUNCH-4",
    "R-AUTH-7",
  ] as const) {
    expect(
      contractRules.childOnly[requiredChildRule],
      `Missing child-side obligation for ${requiredChildRule}`,
    ).toBeDefined();
  }
  expect(contractMarkdown).toContain("- **Contract Version:** `1.3`");
  expect(contractRules.childOnly["R-AUTH-8"]).toContain("emits no account.updated");

  for (const ruleId of Object.keys(contractRules.t3Enforced)) {
    expect(allRuleSet.has(ruleId)).toBe(true);
  }
  for (const ruleId of Object.keys(contractRules.childOnly)) {
    expect(allRuleSet.has(ruleId)).toBe(true);
    expect(contractRules.childOnly[ruleId]!.trim().length).toBeGreaterThan(0);
  }

  // Extract individual test blocks so each rule ID must exist inside the exact named test.
  const testBlocksByFile = new Map<string, Map<string, string>>();
  const loadTestBlocks = (relFile: string): Map<string, string> => {
    const cached = testBlocksByFile.get(relFile);
    if (cached !== undefined) return cached;
    const absPath = NodePath.join(repoRoot, relFile);
    const source = NodeFS.readFileSync(absPath, "utf8");
    const blocks = new Map<string, string>();
    if (relFile.endsWith(".py")) {
      const re = /^(\s*)def (test_[A-Za-z0-9_]+)\(/gm;
      const matches = [...source.matchAll(re)];
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i]!;
        const start = m.index!;
        const end = i + 1 < matches.length ? matches[i + 1]!.index! : source.length;
        blocks.set(m[2]!, source.slice(start, end));
      }
    } else {
      const re = /\bit(?:\.(?:live|effect))?\(\s*(["'`])([\s\S]*?)\1/g;
      const matches = [...source.matchAll(re)];
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i]!;
        const start = m.index!;
        const end = i + 1 < matches.length ? matches[i + 1]!.index! : source.length;
        blocks.set(m[2]!, source.slice(start, end));
      }
    }
    testBlocksByFile.set(relFile, blocks);
    return blocks;
  };

  for (const ruleId of contractRules.allRules) {
    const t3Entries = contractRules.t3Enforced[ruleId];
    const childNote = contractRules.childOnly[ruleId];
    expect(
      (t3Entries !== undefined && t3Entries.length > 0) || childNote !== undefined,
      `Rule ${ruleId} has neither an enforcing T3 test nor a child-only obligation entry`,
    ).toBe(true);
    if (t3Entries !== undefined) {
      expect(t3Entries.length).toBeGreaterThan(0);
      for (const entry of t3Entries) {
        const blocks = loadTestBlocks(entry.file);
        const body = blocks.get(entry.test);
        expect(
          body,
          `Rule ${ruleId} references missing test "${entry.test}" in ${entry.file}`,
        ).toBeDefined();
        expect(
          body !== undefined && hasWholeRuleTag(body, ruleId),
          `Test "${entry.test}" in ${entry.file} does not reference whole rule tag [${ruleId}]`,
        ).toBe(true);
      }
    }
  }
});
