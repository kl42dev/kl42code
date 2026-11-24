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

it("rejects oversized, non-UTF-8, malformed, wrong-model, excess-property, and unmeasured-usage frames", () => {
  expect(decodeGatewayChildFrame(new Uint8Array([0xff, 0xfe]))).toEqual(
    Result.fail({ reason: "invalid-utf8" }),
  );
  expect(decodeGatewayChildFrame(encoder.encode("{"))).toEqual(
    Result.fail({ reason: "invalid-json" }),
  );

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
