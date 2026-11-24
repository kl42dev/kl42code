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
  validateManagedOAuthAuthorizeUrl,
  type OmpGatewayParentFrame,
} from "./gatewayProtocol.ts";

const encoder = new TextEncoder();

it("round-trips every shared parent, child, and safe owner runtime status fixture", () => {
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

  // Deep JSON (> maxJsonDepth) rejected before parse.
  const deepJson = `${'{"a":'.repeat(70)}1${"}".repeat(70)}`;
  expect(decodeGatewayChildFrame(encoder.encode(deepJson))).toEqual(
    Result.fail({ reason: "invalid-frame" }),
  );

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
