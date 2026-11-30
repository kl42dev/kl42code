// @effect-diagnostics nodeBuiltinImport:off -- destination digest tests cross-check SHA-256 directly.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";

import {
  PI_DURABLE_ROUTE_SPECS,
  canonicalizePiDurableHttpsBase,
  computePiDurableDestinationDigest,
  isOpenRouterDynamicAlias,
  resolvePiDurableRoute,
  shapePiDurableCatalog,
  type PiDurableCatalogInputRow,
  type PiDurableResolvedRoute,
  type PiDurableRouteId,
  type PiDurableRouteInput,
  type PiDurableVendor,
} from "./modelRoutes.ts";

const UTF8_ENCODER = new TextEncoder();

function mustResolve(input: PiDurableRouteInput): PiDurableResolvedRoute {
  const result = resolvePiDurableRoute(input);
  if (!result.ok) {
    throw new Error(`Expected route resolution to succeed: ${result.reason} (${result.detail})`);
  }
  return result.route;
}

function stagedRow(
  overrides: Partial<PiDurableCatalogInputRow> & { readonly modelId: string },
): PiDurableCatalogInputRow {
  return {
    name: `Model ${overrides.modelId}`,
    vendor: "openai",
    api: "openai-responses",
    modelType: "chat",
    images: false,
    thinking: ["low", "medium", "high"],
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    ...overrides,
  };
}

function customRow(
  overrides: Partial<PiDurableCatalogInputRow> & { readonly modelId: string },
): PiDurableCatalogInputRow {
  return {
    name: `Custom ${overrides.modelId}`,
    images: true,
    thinking: ["off", "low", "high"],
    contextWindow: 65_536,
    maxOutputTokens: 8_192,
    ...overrides,
  };
}

describe("PI_DURABLE_ROUTE_SPECS and resolvePiDurableRoute", () => {
  it("exposes exactly the six allowlisted route definitions", () => {
    expect(Object.keys(PI_DURABLE_ROUTE_SPECS)).toEqual([
      "openai-responses-v1",
      "custom-responses-v1",
      "custom-chat-v1",
      "openrouter-chat-v1",
      "kimi-coding-chat-candidate-v1",
      "zai-coding-chat-candidate-v1",
    ]);
  });

  it.each([
    {
      routeId: "openai-responses-v1" as const,
      vendor: "openai" as const,
      api: "openai-responses" as const,
      canonicalBase: "https://api.openai.com/v1",
      pathSuffix: "/responses" as const,
      expectedFullUrl: "https://api.openai.com/v1/responses",
      candidateState: "official" as const,
      pricingClass: "official" as const,
      defaultBilling: "pay-per-use" as const,
      reportedCostEligible: false,
    },
    {
      routeId: "openrouter-chat-v1" as const,
      vendor: "openrouter" as const,
      api: "openai-completions" as const,
      canonicalBase: "https://openrouter.ai/api/v1",
      pathSuffix: "/chat/completions" as const,
      expectedFullUrl: "https://openrouter.ai/api/v1/chat/completions",
      candidateState: "official" as const,
      pricingClass: "reported-eligible" as const,
      defaultBilling: "pay-per-use" as const,
      reportedCostEligible: true,
    },
    {
      routeId: "kimi-coding-chat-candidate-v1" as const,
      vendor: "kimi-coding" as const,
      api: "openai-completions" as const,
      canonicalBase: "https://api.kimi.com/coding/v1",
      pathSuffix: "/chat/completions" as const,
      expectedFullUrl: "https://api.kimi.com/coding/v1/chat/completions",
      candidateState: "requires-qualification" as const,
      pricingClass: "official" as const,
      defaultBilling: "subscription" as const,
      reportedCostEligible: false,
    },
    {
      routeId: "zai-coding-chat-candidate-v1" as const,
      vendor: "zai" as const,
      api: "openai-completions" as const,
      canonicalBase: "https://api.z.ai/api/coding/paas/v4",
      pathSuffix: "/chat/completions" as const,
      expectedFullUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      candidateState: "requires-qualification" as const,
      pricingClass: "official" as const,
      defaultBilling: "subscription" as const,
      reportedCostEligible: false,
    },
  ])("resolves built-in route $routeId with exact base, suffix, URL, and policy", (expected) => {
    const spec = PI_DURABLE_ROUTE_SPECS[expected.routeId];
    expect(spec).toEqual({
      ...expected,
      method: "POST",
      authKind: "bearer-key",
    });

    const expectedResolved = {
      ...expected,
      method: "POST",
      authKind: "bearer-key",
      billing: expected.defaultBilling,
    };
    expect(resolvePiDurableRoute({ routeId: expected.routeId })).toEqual({
      ok: true,
      route: expectedResolved,
    });
    expect(resolvePiDurableRoute({ vendor: expected.vendor })).toEqual({
      ok: true,
      route: expectedResolved,
    });
    expect(
      resolvePiDurableRoute({
        routeId: expected.routeId,
        vendor: expected.vendor,
        billing: expected.defaultBilling,
      }),
    ).toEqual({
      ok: true,
      route: expectedResolved,
    });
  });

  it.each([
    {
      label: "omitted endpoint",
      endpoint: undefined,
      expectedRouteId: "openai-responses-v1" as const,
      expectedBase: "https://api.openai.com/v1",
      expectedFullUrl: "https://api.openai.com/v1/responses",
      expectedCandidateState: "official" as const,
      expectedPricingClass: "official" as const,
    },
    {
      label: "exact official base",
      endpoint: "https://api.openai.com/v1",
      expectedRouteId: "openai-responses-v1" as const,
      expectedBase: "https://api.openai.com/v1",
      expectedFullUrl: "https://api.openai.com/v1/responses",
      expectedCandidateState: "official" as const,
      expectedPricingClass: "official" as const,
    },
    {
      label: "official base normalized from case, :443, and trailing slash",
      endpoint: "HTTPS://API.OPENAI.COM:443/v1/",
      expectedRouteId: "openai-responses-v1" as const,
      expectedBase: "https://api.openai.com/v1",
      expectedFullUrl: "https://api.openai.com/v1/responses",
      expectedCandidateState: "official" as const,
      expectedPricingClass: "official" as const,
    },
    {
      label: "same-origin root path",
      endpoint: "https://api.openai.com/",
      expectedRouteId: "custom-responses-v1" as const,
      expectedBase: "https://api.openai.com",
      expectedFullUrl: "https://api.openai.com/responses",
      expectedCandidateState: "custom" as const,
      expectedPricingClass: "custom" as const,
    },
    {
      label: "same-origin alternate path",
      endpoint: "https://api.openai.com/v1/proxy/",
      expectedRouteId: "custom-responses-v1" as const,
      expectedBase: "https://api.openai.com/v1/proxy",
      expectedFullUrl: "https://api.openai.com/v1/proxy/responses",
      expectedCandidateState: "custom" as const,
      expectedPricingClass: "custom" as const,
    },
    {
      label: "same-origin case-distinct path",
      endpoint: "https://api.openai.com/V1",
      expectedRouteId: "custom-responses-v1" as const,
      expectedBase: "https://api.openai.com/V1",
      expectedFullUrl: "https://api.openai.com/V1/responses",
      expectedCandidateState: "custom" as const,
      expectedPricingClass: "custom" as const,
    },
    {
      label: "same host with non-default port",
      endpoint: "https://api.openai.com:8443/v1",
      expectedRouteId: "custom-responses-v1" as const,
      expectedBase: "https://api.openai.com:8443/v1",
      expectedFullUrl: "https://api.openai.com:8443/v1/responses",
      expectedCandidateState: "custom" as const,
      expectedPricingClass: "custom" as const,
    },
    {
      label: "tailnet custom Responses gateway",
      endpoint: "https://gateway.tailnet-01.ts.net/openai/v1/",
      expectedRouteId: "custom-responses-v1" as const,
      expectedBase: "https://gateway.tailnet-01.ts.net/openai/v1",
      expectedFullUrl: "https://gateway.tailnet-01.ts.net/openai/v1/responses",
      expectedCandidateState: "custom" as const,
      expectedPricingClass: "custom" as const,
    },
  ])(
    "classifies vendor 'openai' with $label as $expectedRouteId",
    ({
      endpoint,
      expectedRouteId,
      expectedBase,
      expectedFullUrl,
      expectedCandidateState,
      expectedPricingClass,
    }) => {
      const result = resolvePiDurableRoute(
        endpoint === undefined ? { vendor: "openai" } : { vendor: "openai", endpoint },
      );
      expect(result).toEqual({
        ok: true,
        route: {
          routeId: expectedRouteId,
          vendor: "openai",
          api: "openai-responses",
          canonicalBase: expectedBase,
          pathSuffix: "/responses",
          expectedFullUrl,
          method: "POST",
          authKind: "bearer-key",
          candidateState: expectedCandidateState,
          pricingClass: expectedPricingClass,
          defaultBilling: "pay-per-use",
          billing: "pay-per-use",
          reportedCostEligible: false,
        },
      });
    },
  );

  it.each([
    {
      label: "custom-responses-v1 default pay-per-use",
      input: {
        routeId: "custom-responses-v1",
        endpoint: "https://proxy.internal.example/v1/",
      } satisfies PiDurableRouteInput,
      expectedRouteId: "custom-responses-v1",
      expectedVendor: "openai",
      expectedApi: "openai-responses",
      expectedBase: "https://proxy.internal.example/v1",
      expectedSuffix: "/responses",
      expectedFullUrl: "https://proxy.internal.example/v1/responses",
      expectedBilling: "pay-per-use",
    },
    {
      label: "custom-responses-v1 explicit subscription",
      input: {
        vendor: "openai",
        endpoint: "https://proxy.internal.example/v1",
        billing: "subscription",
      } satisfies PiDurableRouteInput,
      expectedRouteId: "custom-responses-v1",
      expectedVendor: "openai",
      expectedApi: "openai-responses",
      expectedBase: "https://proxy.internal.example/v1",
      expectedSuffix: "/responses",
      expectedFullUrl: "https://proxy.internal.example/v1/responses",
      expectedBilling: "subscription",
    },
    {
      label: "custom-chat-v1 via vendor with root base",
      input: {
        vendor: "openai-compatible",
        endpoint: "https://100.64.0.10:8443/",
      } satisfies PiDurableRouteInput,
      expectedRouteId: "custom-chat-v1",
      expectedVendor: "openai-compatible",
      expectedApi: "openai-completions",
      expectedBase: "https://100.64.0.10:8443",
      expectedSuffix: "/chat/completions",
      expectedFullUrl: "https://100.64.0.10:8443/chat/completions",
      expectedBilling: "pay-per-use",
    },
    {
      label: "custom-chat-v1 explicit subscription and unconditional suffix append",
      input: {
        routeId: "custom-chat-v1",
        endpoint: "https://llm.local.example/v1/chat/completions",
        billing: "subscription",
      } satisfies PiDurableRouteInput,
      expectedRouteId: "custom-chat-v1",
      expectedVendor: "openai-compatible",
      expectedApi: "openai-completions",
      expectedBase: "https://llm.local.example/v1/chat/completions",
      expectedSuffix: "/chat/completions",
      expectedFullUrl: "https://llm.local.example/v1/chat/completions/chat/completions",
      expectedBilling: "subscription",
    },
  ])(
    "resolves custom route ($label)",
    ({
      input,
      expectedRouteId,
      expectedVendor,
      expectedApi,
      expectedBase,
      expectedSuffix,
      expectedFullUrl,
      expectedBilling,
    }) => {
      expect(resolvePiDurableRoute(input)).toEqual({
        ok: true,
        route: {
          routeId: expectedRouteId,
          vendor: expectedVendor,
          api: expectedApi,
          canonicalBase: expectedBase,
          pathSuffix: expectedSuffix,
          expectedFullUrl,
          method: "POST",
          authKind: "bearer-key",
          candidateState: "custom",
          pricingClass: "custom",
          defaultBilling: "pay-per-use",
          billing: expectedBilling,
          reportedCostEligible: false,
        },
      });
    },
  );

  it.each([
    {
      label: "unsupported routeId",
      input: { routeId: "anthropic-messages-v1" },
      reason: "unsupported-route" as const,
    },
    {
      label: "prototype property routeId",
      input: { routeId: "toString" },
      reason: "unsupported-route" as const,
    },
    {
      label: "unsupported vendor anthropic",
      input: { vendor: "anthropic" },
      reason: "unsupported-route" as const,
    },
    {
      label: "unsupported vendor deepseek",
      input: { vendor: "deepseek" },
      reason: "unsupported-route" as const,
    },
    {
      label: "mismatched routeId and vendor",
      input: { routeId: "openrouter-chat-v1", vendor: "openai" },
      reason: "unsupported-route" as const,
    },
    {
      label: "invalid billing string",
      input: { routeId: "openai-responses-v1", billing: "free" },
      reason: "unsupported-route" as const,
    },
    {
      label: "subscription billing on official openai-responses-v1",
      input: { routeId: "openai-responses-v1", billing: "subscription" },
      reason: "unsupported-route" as const,
    },
    {
      label: "subscription billing on vendor openai with official URL",
      input: {
        vendor: "openai",
        endpoint: "https://api.openai.com:443/v1/",
        billing: "subscription",
      },
      reason: "unsupported-route" as const,
    },
    {
      label: "pay-per-use billing on kimi subscription candidate",
      input: { routeId: "kimi-coding-chat-candidate-v1", billing: "pay-per-use" },
      reason: "unsupported-route" as const,
    },
    {
      label: "missing endpoint on custom-chat-v1",
      input: { routeId: "custom-chat-v1" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "missing endpoint on vendor openai-compatible",
      input: { vendor: "openai-compatible" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "missing endpoint on custom-responses-v1",
      input: { routeId: "custom-responses-v1" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "official OpenAI base passed to custom-responses-v1",
      input: { routeId: "custom-responses-v1", endpoint: "HTTPS://API.OPENAI.COM:443/v1/" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "explicit endpoint on built-in openai-responses-v1",
      input: { routeId: "openai-responses-v1", endpoint: "https://api.openai.com/v1" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "explicit endpoint on built-in openrouter-chat-v1",
      input: { routeId: "openrouter-chat-v1", endpoint: "https://openrouter.ai/api/v1" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "explicit endpoint on vendor openrouter",
      input: { vendor: "openrouter", endpoint: "https://openrouter.ai/api/v1" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "explicit endpoint on vendor kimi-coding",
      input: { vendor: "kimi-coding", endpoint: "https://api.kimi.com/coding/v1" },
      reason: "invalid-endpoint" as const,
    },
    {
      label: "explicit endpoint on vendor zai",
      input: { vendor: "zai", endpoint: "https://api.z.ai/api/coding/paas/v4" },
      reason: "invalid-endpoint" as const,
    },
  ])("rejects $label with $reason", ({ input, reason }) => {
    const result = resolvePiDurableRoute(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(reason);
      expect(result.detail.length).toBeGreaterThan(0);
    }
  });

  it.each(["apiKey", "x-api-key", "authorization", "headers", "reportedCostEligible"])(
    "rejects extra own route input property '%s' without echoing key or value",
    (extraKey) => {
      const sentinel = "sk-synthetic-sentinel-do-not-echo";
      const input = {
        vendor: "openai",
        [extraKey]: sentinel,
      } as PiDurableRouteInput;
      const result = resolvePiDurableRoute(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("unsupported-route");
        expect(result.detail).not.toContain(extraKey);
        expect(result.detail).not.toContain(sentinel);
      }

      const withUndefined = resolvePiDurableRoute({
        vendor: "openai",
        [extraKey]: undefined,
      } as PiDurableRouteInput);
      expect(withUndefined.ok).toBe(false);
      if (!withUndefined.ok) {
        expect(withUndefined.reason).toBe("unsupported-route");
      }
    },
  );
});

describe("canonicalizePiDurableHttpsBase", () => {
  it.each([
    { label: "http scheme", raw: "http://example.com/v1" },
    { label: "ftp scheme", raw: "ftp://example.com/v1" },
    { label: "relative path", raw: "/v1/responses" },
    { label: "scheme-relative URL", raw: "//example.com/v1" },
    { label: "missing double slash", raw: "https:/example.com/v1" },
    { label: "empty string", raw: "" },
    { label: "length 513 exceeds 512", raw: `https://example.com/${"a".repeat(493)}` },
    { label: "NUL control character", raw: "https://example.com/v1\u0000" },
    { label: "ESC control character", raw: "https://example.com/v1\u001b" },
    { label: "US control character", raw: "https://example.com/v1\u001f" },
    { label: "DEL control character", raw: "https://example.com/v1\u007f" },
    { label: "tab control character", raw: "https://example.com/v1\t" },
    { label: "newline control character", raw: "https://example.com/v1\n" },
    { label: "carriage return control character", raw: "https://example.com/v1\r" },
    { label: "leading space whitespace", raw: " https://example.com/v1" },
    { label: "trailing space whitespace", raw: "https://example.com/v1 " },
    { label: "internal space whitespace", raw: "https://example.com/v1 /v2" },
    { label: "non-breaking space whitespace", raw: "https://example.com/v1\u00a0" },
    { label: "Unicode NEXT LINE U+0085", raw: "https://example.com/v1\u0085" },
    { label: "Unicode LINE SEPARATOR U+2028", raw: "https://example.com/v1\u2028" },
    { label: "Unicode BOM U+FEFF", raw: "https://example.com/v1\ufeff" },
    { label: "query string '?'", raw: "https://example.com/v1?api_key=sk-secret" },
    { label: "fragment '#'", raw: "https://example.com/v1#section" },
    { label: "backslash '\\' in path", raw: "https://example.com/v1\\v2" },
    { label: "backslash '\\' after host", raw: "https://example.com\\@evil.example/v1" },
    { label: "userinfo '@' with password", raw: "https://user:pass@example.com/v1" },
    { label: "bare '@' in path", raw: "https://example.com/@v1" },
    { label: "lowercase %2f", raw: "https://example.com/v1%2fadmin" },
    { label: "uppercase %2F", raw: "https://example.com/v1%2Fadmin" },
    { label: "lowercase %5c", raw: "https://example.com/v1%5cadmin" },
    { label: "uppercase %5C", raw: "https://example.com/v1%5Cadmin" },
    { label: "lowercase %2e", raw: "https://example.com/%2e%2e/v1" },
    { label: "uppercase %2E", raw: "https://example.com/%2E%2E/v1" },
    { label: "percent-encoded NUL %00 in path", raw: "https://example.com/v1%00" },
    { label: "percent-encoded NUL %00 in host", raw: "https://example.com%00.evil/v1" },
    { label: "raw '.' segment at root", raw: "https://example.com/." },
    { label: "raw '.' segment with trailing slash", raw: "https://example.com/./" },
    { label: "raw '.' segment mid-path", raw: "https://example.com/v1/./v2" },
    { label: "raw '..' segment at root", raw: "https://example.com/.." },
    { label: "raw '..' segment with trailing slash", raw: "https://example.com/../" },
    { label: "raw '..' segment mid-path", raw: "https://example.com/v1/../v2" },
    { label: "empty '//' immediately after scheme", raw: "https:///v1" },
    { label: "empty '//' double root slash", raw: "https://example.com//" },
    { label: "empty '//' double trailing slash", raw: "https://example.com/v1//" },
    { label: "empty '//' mid-path", raw: "https://example.com/v1//v2" },
    { label: "empty host after scheme", raw: "https://" },
    { label: "invalid port", raw: "https://example.com:99999/v1" },
    {
      label: "canonical length 513 after Unicode expansion",
      raw: `https://example.com/${"é".repeat(82)}a`,
    },
    {
      label: "canonical length 620 after Unicode expansion",
      raw: `https://example.com/${"é".repeat(100)}`,
    },
  ])("rejects $label", ({ raw }) => {
    const result = canonicalizePiDurableHttpsBase(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("invalid-endpoint");
      expect(result.detail).not.toContain("sk-secret");
      expect(result.detail).not.toContain("pass@");
    }
  });

  it.each([
    {
      label: "scheme, host, default :443, and trailing slash normalization",
      raw: "HTTPS://API.OpenAI.COM:443/v1/",
      expected: "https://api.openai.com/v1",
    },
    {
      label: "root path without trailing slash",
      raw: "https://example.com",
      expected: "https://example.com",
    },
    {
      label: "root path with default :443 and trailing slash",
      raw: "https://example.com:443/",
      expected: "https://example.com",
    },
    {
      label: "preserves path case and non-default port",
      raw: "https://Gateway.Example.COM:8443/OpenAI/V1/",
      expected: "https://gateway.example.com:8443/OpenAI/V1",
    },
    {
      label: "preserves safe dotted path segments",
      raw: "https://example.com/v1.2/.well-known/v2",
      expected: "https://example.com/v1.2/.well-known/v2",
    },
    {
      label: "accepts RFC 1918 private LAN IPv4 host",
      raw: "https://192.168.1.40:8443/v1/",
      expected: "https://192.168.1.40:8443/v1",
    },
    {
      label: "accepts Tailscale CGNAT IPv4 host",
      raw: "https://100.64.0.12/v1",
      expected: "https://100.64.0.12/v1",
    },
    {
      label: "accepts Tailscale MagicDNS host",
      raw: "https://studio.tailnet-abc.ts.net/v1/",
      expected: "https://studio.tailnet-abc.ts.net/v1",
    },
    {
      label: "accepts Tailscale IPv6 host",
      raw: "https://[fd7a:115c:a1e0::1]:8443/v1/",
      expected: "https://[fd7a:115c:a1e0::1]:8443/v1",
    },
    {
      label: "accepts loopback IPv6 with default :443 stripped",
      raw: "https://[::1]:443/v1/",
      expected: "https://[::1]/v1",
    },
    {
      label: "accepts exact 512-character HTTPS URL",
      raw: `https://example.com/${"a".repeat(492)}`,
      expected: `https://example.com/${"a".repeat(492)}`,
    },
    {
      label: "accepts exact 512-unit canonical URL after Unicode expansion",
      raw: `https://example.com/${"é".repeat(82)}`,
      expected: `https://example.com/${"%C3%A9".repeat(82)}`,
    },
  ])("canonicalizes $label", ({ raw, expected }) => {
    expect(canonicalizePiDurableHttpsBase(raw)).toEqual({
      ok: true,
      canonicalBase: expected,
    });
  });
});

describe("computePiDurableDestinationDigest", () => {
  const goldenInput = {
    environmentId: "env-studio-01",
    instanceId: "pi-durable-openrouter",
    route: mustResolve({ routeId: "openrouter-chat-v1" }),
  };

  it("pins the golden SHA-256 hex digest and stays stable across calls", () => {
    const digest = computePiDurableDestinationDigest(goldenInput);
    expect(digest).toBe("9404a7c449a9ca4924c3b24e48a892eb9356fa4b02162188dc337b8e17b62183");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(computePiDurableDestinationDigest(goldenInput)).toBe(digest);
  });

  it.each([
    {
      label: "environmentId",
      mutated: { ...goldenInput, environmentId: "env-studio-02" },
    },
    {
      label: "instanceId",
      mutated: { ...goldenInput, instanceId: "pi-durable-openrouter-2" },
    },
    {
      label: "route.routeId",
      mutated: {
        ...goldenInput,
        route: { ...goldenInput.route, routeId: "custom-chat-v1" as PiDurableRouteId },
      },
    },
    {
      label: "route.vendor",
      mutated: {
        ...goldenInput,
        route: { ...goldenInput.route, vendor: "openai-compatible" as PiDurableVendor },
      },
    },
    {
      label: "route.canonicalBase",
      mutated: {
        ...goldenInput,
        route: { ...goldenInput.route, canonicalBase: "https://openrouter.ai/api/v2" },
      },
    },
    {
      label: "route.expectedFullUrl",
      mutated: {
        ...goldenInput,
        route: {
          ...goldenInput.route,
          expectedFullUrl: "https://openrouter.ai/api/v1/responses",
        },
      },
    },
  ])("changes when $label changes", ({ mutated }) => {
    const baseline = computePiDurableDestinationDigest(goldenInput);
    expect(computePiDurableDestinationDigest(mutated)).not.toBe(baseline);
  });

  it("binds to the version tag 'pi-durable-destination-v1' and ignores billing", () => {
    const baseline = computePiDurableDestinationDigest(goldenInput);
    const v2Digest = NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify([
          "pi-durable-destination-v2",
          goldenInput.environmentId,
          goldenInput.instanceId,
          goldenInput.route.routeId,
          goldenInput.route.vendor,
          goldenInput.route.canonicalBase,
          goldenInput.route.expectedFullUrl,
        ]),
      )
      .digest("hex");
    expect(baseline).not.toBe(v2Digest);

    const payPerUse = mustResolve({
      routeId: "custom-chat-v1",
      endpoint: "https://gateway.tailnet-01.ts.net/v1",
      billing: "pay-per-use",
    });
    const subscription = mustResolve({
      routeId: "custom-chat-v1",
      endpoint: "https://gateway.tailnet-01.ts.net/v1",
      billing: "subscription",
    });
    expect(
      computePiDurableDestinationDigest({
        environmentId: "env-1",
        instanceId: "inst-1",
        route: payPerUse,
      }),
    ).toBe(
      computePiDurableDestinationDigest({
        environmentId: "env-1",
        instanceId: "inst-1",
        route: subscription,
      }),
    );
  });
});

describe("isOpenRouterDynamicAlias", () => {
  it.each([
    { modelId: "openrouter/auto", expected: true },
    { modelId: "auto", expected: true },
    { modelId: "OpenRouter/Auto", expected: true },
    { modelId: "AUTO", expected: true },
    { modelId: "openai/gpt-4o:free", expected: true },
    { modelId: "openai/gpt-4o:beta", expected: true },
    { modelId: "openai/gpt-4o:nitro", expected: true },
    { modelId: "openai/gpt-4o:floor", expected: true },
    { modelId: "openai/gpt-4o:online", expected: true },
    { modelId: "openai/gpt-4o:exacto", expected: true },
    { modelId: "openai/gpt-4o:extended", expected: true },
    { modelId: "anthropic/claude-sonnet-4:custom-routing", expected: true },
    { modelId: "openai/gpt-4o:", expected: true },
    { modelId: ":free", expected: true },
    { modelId: "openai/gpt-4o", expected: false },
    { modelId: "openai/gpt-4o-auto", expected: false },
    { modelId: "anthropic/claude-3.7-sonnet", expected: false },
    { modelId: "meta-llama/llama-3.3-70b-instruct", expected: false },
    { modelId: "deepseek/deepseek-r1-0528", expected: false },
  ])("classifies '$modelId' as dynamic alias = $expected", ({ modelId, expected }) => {
    expect(isOpenRouterDynamicAlias(modelId)).toBe(expected);
  });
});

describe("shapePiDurableCatalog", () => {
  it("filters official OpenRouter rows to valid chat models, excluding dynamic aliases and wrong partitions", () => {
    const route = mustResolve({ routeId: "openrouter-chat-v1" });
    const result = shapePiDurableCatalog({
      route,
      rows: [
        stagedRow({
          modelId: "openai/gpt-4o",
          name: "  GPT-4o  ",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openai/gpt-4o",
          name: "Ignored wrong API duplicate",
          vendor: "openrouter",
          api: "anthropic-messages",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openrouter/auto",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "auto",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openai/gpt-4o:free",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openai/gpt-4o:nitro",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "black-forest-labs/flux-pro",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "image",
        }),
        stagedRow({
          modelId: "meta/llama-guard-3",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "classifier",
        }),
        stagedRow({
          modelId: "openai/wrong-vendor",
          vendor: "openai",
          api: "openai-completions",
          modelType: "chat",
        }),
        {
          modelId: "example/missing-vendor",
          name: "Missing vendor",
          api: "openai-completions",
          modelType: "chat",
          images: false,
          thinking: [],
          contextWindow: 128_000,
          maxOutputTokens: 16_384,
        },
        stagedRow({
          modelId: "../escape",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openai/bad-bounds",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
          contextWindow: 1000,
          maxOutputTokens: 1001,
        }),
        stagedRow({
          modelId: "openai/control-name",
          name: "Bad\u0000Name",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openai/blank-name",
          name: "   ",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
        }),
        stagedRow({
          modelId: "openai/bad-thinking",
          vendor: "openrouter",
          api: "openai-completions",
          modelType: "chat",
          thinking: ["low", "low"],
        }),
      ],
      priorityModelIds: ["openrouter/auto", "openai/gpt-4o:free", "openai/gpt-4o"],
    });

    expect(result).toEqual({
      ok: true,
      omittedCount: 0,
      trafficEligible: true,
      models: [
        {
          vendor: "openrouter",
          slug: "openrouter/openai/gpt-4o",
          modelId: "openai/gpt-4o",
          name: "GPT-4o",
          isCustom: false,
          images: false,
          thinking: ["low", "medium", "high"],
          contextWindow: 128_000,
          maxOutputTokens: 16_384,
        },
      ],
    });
  });

  it("shapes custom-responses-v1 with staged official filtering above 32 rows while keeping custom route pricing", () => {
    const route = mustResolve({
      vendor: "openai",
      endpoint: "https://proxy.tailnet-01.ts.net/v1",
    });
    expect(route.candidateState).toBe("custom");
    expect(route.pricingClass).toBe("custom");
    expect(route.reportedCostEligible).toBe(false);

    const rows: PiDurableCatalogInputRow[] = [
      stagedRow({ modelId: "gpt-legacy", api: "openai-completions", modelType: "chat" }),
      stagedRow({ modelId: "gpt-bad-tokens", maxOutputTokens: -1 }),
      ...Array.from({ length: 35 }, (_, index) =>
        stagedRow({ modelId: `gpt-model-${String(index).padStart(2, "0")}` }),
      ),
    ];

    const result = shapePiDurableCatalog({ route, rows });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.models).toHaveLength(35);
      expect(result.omittedCount).toBe(0);
      expect(result.trafficEligible).toBe(true);
      expect(result.models.every((model) => !model.isCustom && model.vendor === "openai")).toBe(
        true,
      );
    }
  });

  it.each([
    {
      label: "trimmed whitespace",
      rawName: "  GPT-5 Mini  ",
      expectedName: "GPT-5 Mini",
    },
    {
      label: "exact 96-character cap",
      rawName: "A".repeat(120),
      expectedName: "A".repeat(96),
    },
    {
      label: "trim before 96-character cap",
      rawName: `  ${"B".repeat(96)}  `,
      expectedName: "B".repeat(96),
    },
    {
      label: "trailing space dropped after 96-character slice",
      rawName: `${"C".repeat(95)} trailing`,
      expectedName: "C".repeat(95),
    },
    {
      label: "unpaired high surrogate dropped at 96-character boundary",
      rawName: `${"D".repeat(95)}😀`,
      expectedName: "D".repeat(95),
    },
  ])("normalizes official model name ($label)", ({ rawName, expectedName }) => {
    const route = mustResolve({ routeId: "openai-responses-v1" });
    const result = shapePiDurableCatalog({
      route,
      rows: [stagedRow({ modelId: "gpt-5", name: rawName })],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.models[0]?.name).toBe(expectedName);
    }
  });

  it("rejects duplicate surviving IDs and zero surviving rows on official routes as invalid-catalog", () => {
    const route = mustResolve({ routeId: "openai-responses-v1" });

    const duplicate = shapePiDurableCatalog({
      route,
      rows: [
        stagedRow({ modelId: "gpt-5", name: "First" }),
        stagedRow({ modelId: "gpt-5", name: "Second" }),
      ],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.reason).toBe("invalid-catalog");

    const empty = shapePiDurableCatalog({ route, rows: [] });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toBe("invalid-catalog");

    const allFiltered = shapePiDurableCatalog({
      route,
      rows: [
        stagedRow({ modelId: "gpt-legacy", api: "openai-completions" }),
        stagedRow({ modelId: "gpt-image", modelType: "image" }),
      ],
    });
    expect(allFiltered.ok).toBe(false);
    if (!allFiltered.ok) expect(allFiltered.reason).toBe("invalid-catalog");
  });

  it("accepts 1 to 32 valid custom-chat-v1 rows including colon-tagged model IDs", () => {
    const route = mustResolve({
      routeId: "custom-chat-v1",
      endpoint: "https://192.168.1.50:8443/v1",
    });

    const single = shapePiDurableCatalog({
      route,
      rows: [customRow({ modelId: "qwen2.5-coder:32b", name: "Qwen 2.5 Coder 32B" })],
    });
    expect(single).toEqual({
      ok: true,
      omittedCount: 0,
      trafficEligible: true,
      models: [
        {
          vendor: "openai-compatible",
          slug: "openai-compatible/qwen2.5-coder:32b",
          modelId: "qwen2.5-coder:32b",
          name: "Qwen 2.5 Coder 32B",
          isCustom: true,
          images: true,
          thinking: ["off", "low", "high"],
          contextWindow: 65_536,
          maxOutputTokens: 8_192,
        },
      ],
    });

    const thirtyTwo = shapePiDurableCatalog({
      route,
      rows: Array.from({ length: 32 }, (_, index) =>
        customRow({ modelId: `custom-${String(index).padStart(2, "0")}` }),
      ),
    });
    expect(thirtyTwo.ok).toBe(true);
    if (thirtyTwo.ok) {
      expect(thirtyTwo.models).toHaveLength(32);
      expect(thirtyTwo.omittedCount).toBe(0);
    }
  });

  it.each([
    { label: "0 rows", rows: [] },
    {
      label: "33 rows",
      rows: Array.from({ length: 33 }, (_, index) => customRow({ modelId: `m-${index}` })),
    },
    {
      label: "duplicate modelId",
      rows: [customRow({ modelId: "dup" }), customRow({ modelId: "dup", name: "Other" })],
    },
    {
      label: "invalid modelId with leading dash",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "-bad" })],
    },
    {
      label: "invalid modelId exceeding 192 chars",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "a".repeat(193) })],
    },
    {
      label: "empty ModelName",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: "" })],
    },
    {
      label: "leading whitespace ModelName",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: " Leading" })],
    },
    {
      label: "overlong 97-char ModelName",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: "N".repeat(97) })],
    },
    {
      label: "control character in ModelName",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: "Bad\nName" })],
    },
    {
      label: "unknown thinking level",
      rows: [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", thinking: ["low", "turbo"] }),
      ],
    },
    {
      label: "duplicate thinking level",
      rows: [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", thinking: ["high", "high"] }),
      ],
    },
    {
      label: "maxOutputTokens exceeding contextWindow",
      rows: [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: 4096, maxOutputTokens: 4097 }),
      ],
    },
    {
      label: "zero contextWindow",
      rows: [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: 0, maxOutputTokens: 0 }),
      ],
    },
    {
      label: "fractional maxOutputTokens",
      rows: [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: 4096, maxOutputTokens: 1024.5 }),
      ],
    },
    {
      label: "mismatched declared vendor",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "bad", vendor: "openai" })],
    },
    {
      label: "mismatched declared api",
      rows: [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", api: "openai-responses" }),
      ],
    },
    {
      label: "non-chat modelType",
      rows: [customRow({ modelId: "good" }), customRow({ modelId: "bad", modelType: "embedding" })],
    },
  ])("fails custom-chat-v1 atomically on $label", ({ rows }) => {
    const route = mustResolve({
      routeId: "custom-chat-v1",
      endpoint: "https://gateway.tailnet-01.ts.net/v1",
    });
    const result = shapePiDurableCatalog({ route, rows });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("invalid-catalog");
    }
  });

  it("orders validated deduplicated priorityModelIds first in caller order, then UTF-16 code-unit slug order", () => {
    const route = mustResolve({ routeId: "openai-responses-v1" });
    const result = shapePiDurableCatalog({
      route,
      rows: [
        stagedRow({ modelId: "a-model" }),
        stagedRow({ modelId: "B-model" }),
        stagedRow({ modelId: "gpt-2" }),
        stagedRow({ modelId: "gpt-10" }),
        stagedRow({ modelId: "z-priority", thinking: [] }),
        stagedRow({ modelId: "constructor" }),
      ],
      priorityModelIds: ["missing-id", "z-priority", "gpt-2", "z-priority", "toString"],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.models.map((model) => model.modelId)).toEqual([
        "z-priority",
        "gpt-2",
        "B-model",
        "a-model",
        "constructor",
        "gpt-10",
      ]);
      expect(result.omittedCount).toBe(0);
    }
  });

  it("enforces the 128-row cap after prioritizing defaults and stays within 256 KiB", () => {
    const route = mustResolve({ routeId: "openai-responses-v1" });
    const rows = Array.from({ length: 135 }, (_, index) =>
      stagedRow({
        modelId: `m-${String(index).padStart(3, "0")}`,
        name: "€".repeat(96),
        thinking: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      }),
    );

    const result = shapePiDurableCatalog({
      route,
      rows,
      priorityModelIds: ["m-134"],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.models).toHaveLength(128);
      expect(result.omittedCount).toBe(7);
      expect(result.models[0]?.modelId).toBe("m-134");
      expect(result.models[1]?.modelId).toBe("m-000");
      expect(result.models[127]?.modelId).toBe("m-126");
      const serializedBytes = UTF8_ENCODER.encode(`${JSON.stringify(result.models)}\n`).byteLength;
      expect(serializedBytes).toBeLessThanOrEqual(256 * 1024);
    }
  });

  it("enforces staged input bounds before work and catches late duplicates beyond the 128-row cap", () => {
    const route = mustResolve({ routeId: "openai-responses-v1" });
    const makeRows = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        stagedRow({ modelId: `m-${String(index).padStart(6, "0")}` }),
      );

    const atLimit = shapePiDurableCatalog({
      route,
      rows: makeRows(4096),
      priorityModelIds: Array.from(
        { length: 128 },
        (_, index) => `m-${String(index).padStart(6, "0")}`,
      ),
    });
    expect(atLimit.ok).toBe(true);
    if (atLimit.ok) {
      expect(atLimit.models).toHaveLength(128);
      expect(atLimit.omittedCount).toBe(3968);
    }

    const overRowLimit = shapePiDurableCatalog({ route, rows: makeRows(4097) });
    expect(overRowLimit.ok).toBe(false);
    if (!overRowLimit.ok) expect(overRowLimit.reason).toBe("invalid-catalog");

    const hugeProbe = shapePiDurableCatalog({ route, rows: makeRows(131_072) });
    expect(hugeProbe.ok).toBe(false);
    if (!hugeProbe.ok) expect(hugeProbe.reason).toBe("invalid-catalog");

    const overPriorityLimit = shapePiDurableCatalog({
      route,
      rows: [stagedRow({ modelId: "m-0" })],
      priorityModelIds: Array.from({ length: 129 }, (_, index) => `p-${index}`),
    });
    expect(overPriorityLimit.ok).toBe(false);
    if (!overPriorityLimit.ok) expect(overPriorityLimit.reason).toBe("invalid-catalog");

    const lateDuplicate = shapePiDurableCatalog({
      route,
      rows: [...makeRows(149), stagedRow({ modelId: "m-000000" })],
    });
    expect(lateDuplicate.ok).toBe(false);
    if (!lateDuplicate.ok) expect(lateDuplicate.reason).toBe("invalid-catalog");
  });

  it("checks the UTF-8 serialized JSON + newline byte budget before admitting each row", () => {
    const route = mustResolve({ routeId: "openrouter-chat-v1" });
    const rows = [
      stagedRow({
        modelId: "alpha/model-1",
        name: "日本語モデル α",
        vendor: "openrouter",
        api: "openai-completions",
      }),
      stagedRow({
        modelId: "beta/model-2",
        name: "日本語モデル β",
        vendor: "openrouter",
        api: "openai-completions",
      }),
      stagedRow({
        modelId: "gamma/model-3",
        name: "日本語モデル γ",
        vendor: "openrouter",
        api: "openai-completions",
      }),
    ];

    const full = shapePiDurableCatalog({ route, rows });
    expect(full.ok).toBe(true);
    if (!full.ok) return;

    const exactTwoBytes = UTF8_ENCODER.encode(
      `${JSON.stringify(full.models.slice(0, 2))}\n`,
    ).byteLength;

    const fitsTwo = shapePiDurableCatalog({ route, rows, maxBytes: exactTwoBytes });
    expect(fitsTwo).toEqual({
      ok: true,
      models: full.models.slice(0, 2),
      omittedCount: 1,
      trafficEligible: true,
    });

    const oneByteShort = shapePiDurableCatalog({ route, rows, maxBytes: exactTwoBytes - 1 });
    expect(oneByteShort).toEqual({
      ok: true,
      models: full.models.slice(0, 1),
      omittedCount: 2,
      trafficEligible: true,
    });
    if (oneByteShort.ok) {
      expect(
        UTF8_ENCODER.encode(`${JSON.stringify(oneByteShort.models)}\n`).byteLength,
      ).toBeLessThanOrEqual(exactTwoBytes - 1);
    }

    const tooSmall = shapePiDurableCatalog({ route, rows, maxBytes: 10 });
    expect(tooSmall.ok).toBe(false);
    if (!tooSmall.ok) expect(tooSmall.reason).toBe("invalid-catalog");

    const aboveCeiling = shapePiDurableCatalog({ route, rows, maxBytes: 256 * 1024 + 1 });
    expect(aboveCeiling.ok).toBe(false);
    if (!aboveCeiling.ok) expect(aboveCeiling.reason).toBe("invalid-catalog");
  });

  it.each([
    {
      routeId: "kimi-coding-chat-candidate-v1" as const,
      vendor: "kimi-coding" as const,
      otherCandidate: "zai-coding-chat-candidate-v1" as const,
      modelId: "kimi-for-coding",
    },
    {
      routeId: "zai-coding-chat-candidate-v1" as const,
      vendor: "zai" as const,
      otherCandidate: "kimi-coding-chat-candidate-v1" as const,
      modelId: "glm-5",
    },
  ])(
    "marks requires-qualification route $routeId traffic-eligible only when listed in qualifiedRoutes",
    ({ routeId, vendor, otherCandidate, modelId }) => {
      const route = mustResolve({ routeId });
      const rowWithExtraFlag = {
        ...stagedRow({
          modelId,
          vendor,
          api: "openai-completions",
          modelType: "chat",
        }),
        qualified: true,
      } as PiDurableCatalogInputRow;

      const unqualified = shapePiDurableCatalog({ route, rows: [rowWithExtraFlag] });
      expect(unqualified.ok).toBe(true);
      if (unqualified.ok) {
        expect(unqualified.trafficEligible).toBe(false);
        expect(unqualified.models).toHaveLength(1);
      }

      const wrongQualification = shapePiDurableCatalog({
        route,
        rows: [rowWithExtraFlag],
        qualifiedRoutes: new Set<PiDurableRouteId>([otherCandidate]),
      });
      expect(wrongQualification.ok).toBe(true);
      if (wrongQualification.ok) {
        expect(wrongQualification.trafficEligible).toBe(false);
      }

      const qualified = shapePiDurableCatalog({
        route,
        rows: [rowWithExtraFlag],
        qualifiedRoutes: new Set<PiDurableRouteId>([routeId]),
      });
      expect(qualified.ok).toBe(true);
      if (qualified.ok) {
        expect(qualified.trafficEligible).toBe(true);
        expect(qualified.models[0]?.slug).toBe(`${vendor}/${modelId}`);
      }

      const missingVendor = shapePiDurableCatalog({
        route,
        rows: [
          {
            modelId: "example/foreign-model",
            name: "Unpartitioned",
            api: "openai-completions",
            modelType: "chat",
            images: false,
            thinking: [],
            contextWindow: 128_000,
            maxOutputTokens: 16_384,
          },
        ],
        qualifiedRoutes: new Set<PiDurableRouteId>([routeId]),
      });
      expect(missingVendor.ok).toBe(false);
      if (!missingVendor.ok) {
        expect(missingVendor.reason).toBe("invalid-catalog");
      }
    },
  );
});
