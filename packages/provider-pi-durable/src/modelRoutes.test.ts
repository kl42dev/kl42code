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
  it("exposes exactly the six allowlisted route IDs", () => {
    expect(new Set(Object.keys(PI_DURABLE_ROUTE_SPECS))).toEqual(
      new Set([
        "openai-responses-v1",
        "custom-responses-v1",
        "custom-chat-v1",
        "openrouter-chat-v1",
        "kimi-coding-chat-candidate-v1",
        "zai-coding-chat-candidate-v1",
      ]),
    );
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
    const byRouteId = resolvePiDurableRoute({ routeId: expected.routeId });
    expect(byRouteId).toEqual({
      ok: true,
      route: {
        ...expected,
        method: "POST",
        authKind: "bearer-key",
        billing: expected.defaultBilling,
      },
    });
    expect(PI_DURABLE_ROUTE_SPECS[expected.routeId]).toEqual({
      ...expected,
      method: "POST",
      authKind: "bearer-key",
    });
    expect(resolvePiDurableRoute({ vendor: expected.vendor })).toEqual(byRouteId);
    expect(
      resolvePiDurableRoute({
        routeId: expected.routeId,
        vendor: expected.vendor,
        billing: expected.defaultBilling,
      }),
    ).toEqual(byRouteId);
  });

  it.each([
    [
      "exact official base",
      "https://api.openai.com/v1",
      "openai-responses-v1",
      "https://api.openai.com/v1",
      "official",
    ],
    [
      "official base normalized from case, :443, and trailing slash",
      "HTTPS://API.OPENAI.COM:443/v1/",
      "openai-responses-v1",
      "https://api.openai.com/v1",
      "official",
    ],
    [
      "same-origin root path",
      "https://api.openai.com/",
      "custom-responses-v1",
      "https://api.openai.com",
      "custom",
    ],
    [
      "same-origin alternate path",
      "https://api.openai.com/v1/proxy/",
      "custom-responses-v1",
      "https://api.openai.com/v1/proxy",
      "custom",
    ],
    [
      "same-origin case-distinct path",
      "https://api.openai.com/V1",
      "custom-responses-v1",
      "https://api.openai.com/V1",
      "custom",
    ],
    [
      "same host with non-default port",
      "https://api.openai.com:8443/v1",
      "custom-responses-v1",
      "https://api.openai.com:8443/v1",
      "custom",
    ],
    [
      "tailnet custom Responses gateway",
      "https://gateway.tailnet-01.ts.net/openai/v1/",
      "custom-responses-v1",
      "https://gateway.tailnet-01.ts.net/openai/v1",
      "custom",
    ],
  ] as const)(
    "classifies vendor 'openai' with %s as %s",
    (_label, endpoint, expectedRouteId, expectedBase, expectedClass) => {
      expect(resolvePiDurableRoute({ vendor: "openai", endpoint })).toEqual({
        ok: true,
        route: {
          routeId: expectedRouteId,
          vendor: "openai",
          api: "openai-responses",
          canonicalBase: expectedBase,
          pathSuffix: "/responses",
          expectedFullUrl: `${expectedBase}/responses`,
          method: "POST",
          authKind: "bearer-key",
          candidateState: expectedClass,
          pricingClass: expectedClass,
          defaultBilling: "pay-per-use",
          billing: "pay-per-use",
          reportedCostEligible: false,
        },
      });
    },
  );

  it.each([
    [
      "custom-responses-v1 default pay-per-use",
      { routeId: "custom-responses-v1", endpoint: "https://proxy.internal.example/v1/" },
      "custom-responses-v1",
      "openai",
      "openai-responses",
      "https://proxy.internal.example/v1",
      "/responses",
      "pay-per-use",
    ],
    [
      "custom-responses-v1 explicit subscription and already suffixed base with trailing slash",
      {
        vendor: "openai",
        endpoint: "https://proxy.internal.example/v1/responses/",
        billing: "subscription",
      },
      "custom-responses-v1",
      "openai",
      "openai-responses",
      "https://proxy.internal.example/v1/responses",
      "/responses",
      "subscription",
    ],
    [
      "custom-chat-v1 via vendor with root base",
      { vendor: "openai-compatible", endpoint: "https://100.64.0.10:8443/" },
      "custom-chat-v1",
      "openai-compatible",
      "openai-completions",
      "https://100.64.0.10:8443",
      "/chat/completions",
      "pay-per-use",
    ],
    [
      "custom-chat-v1 explicit subscription and already suffixed base with trailing slash",
      {
        routeId: "custom-chat-v1",
        endpoint: "https://llm.local.example/v1/chat/completions/",
        billing: "subscription",
      },
      "custom-chat-v1",
      "openai-compatible",
      "openai-completions",
      "https://llm.local.example/v1/chat/completions",
      "/chat/completions",
      "subscription",
    ],
  ] as const)(
    "resolves custom route (%s)",
    (_label, input, routeId, vendor, api, canonicalBase, pathSuffix, billing) => {
      expect(resolvePiDurableRoute(input)).toEqual({
        ok: true,
        route: {
          routeId,
          vendor,
          api,
          canonicalBase,
          pathSuffix,
          expectedFullUrl: `${canonicalBase}${pathSuffix}`,
          method: "POST",
          authKind: "bearer-key",
          candidateState: "custom",
          pricingClass: "custom",
          defaultBilling: "pay-per-use",
          billing,
          reportedCostEligible: false,
        },
      });
    },
  );

  it.each([
    ["unsupported routeId", { routeId: "anthropic-messages-v1" }, "unsupported-route"],
    ["prototype property routeId", { routeId: "toString" }, "unsupported-route"],
    ["unsupported vendor anthropic", { vendor: "anthropic" }, "unsupported-route"],
    ["unsupported vendor deepseek", { vendor: "deepseek" }, "unsupported-route"],
    [
      "mismatched routeId and vendor",
      { routeId: "openrouter-chat-v1", vendor: "openai" },
      "unsupported-route",
    ],
    [
      "invalid billing string",
      { routeId: "openai-responses-v1", billing: "free" },
      "unsupported-route",
    ],
    [
      "subscription billing on official openai-responses-v1",
      { routeId: "openai-responses-v1", billing: "subscription" },
      "unsupported-route",
    ],
    [
      "subscription billing on vendor openai with official URL",
      { vendor: "openai", endpoint: "https://api.openai.com:443/v1/", billing: "subscription" },
      "unsupported-route",
    ],
    [
      "pay-per-use billing on kimi subscription candidate",
      { routeId: "kimi-coding-chat-candidate-v1", billing: "pay-per-use" },
      "unsupported-route",
    ],
    ["missing endpoint on custom-chat-v1", { routeId: "custom-chat-v1" }, "invalid-endpoint"],
    [
      "missing endpoint on vendor openai-compatible",
      { vendor: "openai-compatible" },
      "invalid-endpoint",
    ],
    [
      "missing endpoint on custom-responses-v1",
      { routeId: "custom-responses-v1" },
      "invalid-endpoint",
    ],
    [
      "official OpenAI base passed to custom-responses-v1",
      { routeId: "custom-responses-v1", endpoint: "HTTPS://API.OPENAI.COM:443/v1/" },
      "invalid-endpoint",
    ],
    [
      "explicit endpoint on built-in openai-responses-v1",
      { routeId: "openai-responses-v1", endpoint: "https://api.openai.com/v1" },
      "invalid-endpoint",
    ],
    [
      "explicit endpoint on built-in openrouter-chat-v1",
      { routeId: "openrouter-chat-v1", endpoint: "https://openrouter.ai/api/v1" },
      "invalid-endpoint",
    ],
    [
      "explicit endpoint on vendor openrouter",
      { vendor: "openrouter", endpoint: "https://openrouter.ai/api/v1" },
      "invalid-endpoint",
    ],
    [
      "explicit endpoint on vendor kimi-coding",
      { vendor: "kimi-coding", endpoint: "https://api.kimi.com/coding/v1" },
      "invalid-endpoint",
    ],
    [
      "explicit endpoint on vendor zai",
      { vendor: "zai", endpoint: "https://api.z.ai/api/coding/paas/v4" },
      "invalid-endpoint",
    ],
  ] as const)("rejects %s", (_label, input, reason) => {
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
      const result = resolvePiDurableRoute({
        vendor: "openai",
        [extraKey]: sentinel,
      } as PiDurableRouteInput);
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
      if (!withUndefined.ok) expect(withUndefined.reason).toBe("unsupported-route");
    },
  );
});

describe("canonicalizePiDurableHttpsBase", () => {
  it.each([
    ["http scheme", "http://example.com/v1"],
    ["ftp scheme", "ftp://example.com/v1"],
    ["relative path", "/v1/responses"],
    ["scheme-relative URL", "//example.com/v1"],
    ["missing double slash", "https:/example.com/v1"],
    ["empty string", ""],
    ["length 513 exceeds 512", `https://example.com/${"a".repeat(493)}`],
    ["NUL control character", "https://example.com/v1\u0000"],
    ["ESC control character", "https://example.com/v1\u001b"],
    ["US control character", "https://example.com/v1\u001f"],
    ["DEL control character", "https://example.com/v1\u007f"],
    ["tab control character", "https://example.com/v1\t"],
    ["newline control character", "https://example.com/v1\n"],
    ["carriage return control character", "https://example.com/v1\r"],
    ["leading space whitespace", " https://example.com/v1"],
    ["trailing space whitespace", "https://example.com/v1 "],
    ["internal space whitespace", "https://example.com/v1 /v2"],
    ["non-breaking space whitespace", "https://example.com/v1\u00a0"],
    ["Unicode NEXT LINE U+0085", "https://example.com/v1\u0085"],
    ["Unicode LINE SEPARATOR U+2028", "https://example.com/v1\u2028"],
    ["Unicode BOM U+FEFF", "https://example.com/v1\ufeff"],
    ["query string '?'", "https://example.com/v1?api_key=sk-secret"],
    ["fragment '#'", "https://example.com/v1#section"],
    ["backslash '\\' in path", "https://example.com/v1\\v2"],
    ["backslash '\\' after host", "https://example.com\\@evil.example/v1"],
    ["userinfo '@' with password", "https://user:pass@example.com/v1"],
    ["bare '@' in path", "https://example.com/@v1"],
    ["lowercase %2f", "https://example.com/v1%2fadmin"],
    ["uppercase %2F", "https://example.com/v1%2Fadmin"],
    ["lowercase %5c", "https://example.com/v1%5cadmin"],
    ["uppercase %5C", "https://example.com/v1%5Cadmin"],
    ["lowercase %2e", "https://example.com/%2e%2e/v1"],
    ["uppercase %2E", "https://example.com/%2E%2E/v1"],
    ["percent-encoded NUL %00 in path", "https://example.com/v1%00"],
    ["percent-encoded NUL %00 in host", "https://example.com%00.evil/v1"],
    ["raw '.' segment at root", "https://example.com/."],
    ["raw '.' segment with trailing slash", "https://example.com/./"],
    ["raw '.' segment mid-path", "https://example.com/v1/./v2"],
    ["raw '..' segment at root", "https://example.com/.."],
    ["raw '..' segment with trailing slash", "https://example.com/../"],
    ["raw '..' segment mid-path", "https://example.com/v1/../v2"],
    ["empty '//' immediately after scheme", "https:///v1"],
    ["empty '//' double root slash", "https://example.com//"],
    ["empty '//' double trailing slash", "https://example.com/v1//"],
    ["empty '//' mid-path", "https://example.com/v1//v2"],
    ["empty host after scheme", "https://"],
    ["invalid port", "https://example.com:99999/v1"],
    ["canonical length 513 after Unicode expansion", `https://example.com/${"é".repeat(82)}a`],
    ["canonical length 620 after Unicode expansion", `https://example.com/${"é".repeat(100)}`],
  ] as const)("rejects %s", (_label, raw) => {
    const result = canonicalizePiDurableHttpsBase(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("invalid-endpoint");
      expect(result.detail).not.toContain("sk-secret");
      expect(result.detail).not.toContain("pass@");
    }
  });

  it.each([
    [
      "scheme, host, default :443, and trailing slash",
      "HTTPS://API.OpenAI.COM:443/v1/",
      "https://api.openai.com/v1",
    ],
    ["root path without trailing slash", "https://example.com", "https://example.com"],
    [
      "root path with default :443 and trailing slash",
      "https://example.com:443/",
      "https://example.com",
    ],
    [
      "path case and non-default port",
      "https://Gateway.Example.COM:8443/OpenAI/V1/",
      "https://gateway.example.com:8443/OpenAI/V1",
    ],
    [
      "safe dotted path segments",
      "https://example.com/v1.2/.well-known/v2",
      "https://example.com/v1.2/.well-known/v2",
    ],
    ["IDN punycode host", "https://bücher.example/v1/", "https://xn--bcher-kva.example/v1"],
    [
      "ordinary percent-encoded path",
      "https://gateway.example/%76%31",
      "https://gateway.example/%76%31",
    ],
    ["IPv4 hex literal", "https://0xc0.0x00.0x02.0x01/v1", "https://192.0.2.1/v1"],
    ["IPv4 integer literal", "https://3221225985/v1", "https://192.0.2.1/v1"],
    [
      "expanded mixed-case IPv6 literal with :443",
      "https://[FD7A:115C:0000:0000::1]:443/v1/",
      "https://[fd7a:115c::1]/v1",
    ],
    [
      "already suffixed base with trailing slash",
      "https://gateway.example/v1/responses/",
      "https://gateway.example/v1/responses",
    ],
    [
      "RFC 1918 private LAN IPv4 host",
      "https://192.168.1.40:8443/v1/",
      "https://192.168.1.40:8443/v1",
    ],
    ["Tailscale CGNAT IPv4 host", "https://100.64.0.12/v1", "https://100.64.0.12/v1"],
    [
      "Tailscale MagicDNS host",
      "https://studio.tailnet-abc.ts.net/v1/",
      "https://studio.tailnet-abc.ts.net/v1",
    ],
    ["loopback IPv6 with default :443 stripped", "https://[::1]:443/v1/", "https://[::1]/v1"],
    [
      "exact 512-unit ASCII URL",
      `https://example.com/${"a".repeat(492)}`,
      `https://example.com/${"a".repeat(492)}`,
    ],
    [
      "exact 512-unit canonical URL after Unicode expansion",
      `https://example.com/${"é".repeat(82)}`,
      `https://example.com/${"%C3%A9".repeat(82)}`,
    ],
  ] as const)("canonicalizes %s and round-trips both full URLs", (_label, raw, expected) => {
    expect(canonicalizePiDurableHttpsBase(raw)).toEqual({ ok: true, canonicalBase: expected });
    for (const vendor of ["openai", "openai-compatible"] as const) {
      const resolved = mustResolve({ vendor, endpoint: raw });
      expect(new URL(resolved.expectedFullUrl).href).toBe(resolved.expectedFullUrl);
    }
  });
});

describe("computePiDurableDestinationDigest", () => {
  const goldenInput = {
    environmentId: "env-studio-01",
    instanceId: "pi-durable-openrouter",
    route: mustResolve({ routeId: "openrouter-chat-v1" }),
  };

  it("pins the golden SHA-256 hex digest, stays stable across calls, and ignores billing", () => {
    const digest = computePiDurableDestinationDigest(goldenInput);
    expect(digest).toBe("9404a7c449a9ca4924c3b24e48a892eb9356fa4b02162188dc337b8e17b62183");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(computePiDurableDestinationDigest(goldenInput)).toBe(digest);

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

  it.each([
    ["environmentId", { ...goldenInput, environmentId: "env-studio-02" }],
    ["instanceId", { ...goldenInput, instanceId: "pi-durable-openrouter-2" }],
    [
      "route.routeId",
      {
        ...goldenInput,
        route: { ...goldenInput.route, routeId: "custom-chat-v1" as PiDurableRouteId },
      },
    ],
    [
      "route.vendor",
      {
        ...goldenInput,
        route: { ...goldenInput.route, vendor: "openai-compatible" as PiDurableVendor },
      },
    ],
    [
      "route.canonicalBase",
      {
        ...goldenInput,
        route: { ...goldenInput.route, canonicalBase: "https://openrouter.ai/api/v2" },
      },
    ],
    [
      "route.expectedFullUrl",
      {
        ...goldenInput,
        route: { ...goldenInput.route, expectedFullUrl: "https://openrouter.ai/api/v1/responses" },
      },
    ],
  ] as const)("changes when %s changes", (_label, mutated) => {
    expect(computePiDurableDestinationDigest(mutated)).not.toBe(
      computePiDurableDestinationDigest(goldenInput),
    );
  });
});

describe("isOpenRouterDynamicAlias", () => {
  it.each([
    ["openrouter/auto", true],
    ["auto", true],
    ["OpenRouter/Auto", false],
    ["AUTO", false],
    ["provider:group/model", false],
    ["provider:group/model:free", true],
    ["openai/gpt-4o:free", true],
    ["anthropic/claude-sonnet-4:custom-routing", true],
    ["openai/gpt-4o:", true],
    [":free", true],
    ["openai/gpt-4o", false],
    ["openai/gpt-4o-auto", false],
  ] as const)("classifies '%s' as dynamic alias = %s", (modelId, expected) => {
    expect(isOpenRouterDynamicAlias(modelId)).toBe(expected);
  });
});

describe("shapePiDurableCatalog", () => {
  it("filters official OpenRouter rows to valid chat models, excluding aliases, missing/wrong vendor, and malformed metadata", () => {
    const route = mustResolve({ routeId: "openrouter-chat-v1" });
    const orRow = (overrides: Partial<PiDurableCatalogInputRow> & { readonly modelId: string }) =>
      stagedRow({
        vendor: "openrouter",
        api: "openai-completions",
        modelType: "chat",
        ...overrides,
      });
    const result = shapePiDurableCatalog({
      route,
      rows: [
        orRow({ modelId: "openai/gpt-4o", name: "  GPT-4o  " }),
        orRow({
          modelId: "openai/gpt-4o",
          name: "Ignored wrong API duplicate",
          api: "anthropic-messages",
        }),
        orRow({ modelId: "openrouter/auto" }),
        orRow({ modelId: "auto" }),
        orRow({ modelId: "openai/gpt-4o:free" }),
        orRow({ modelId: "black-forest-labs/flux-pro", modelType: "image" }),
        orRow({ modelId: "meta/llama-guard-3", modelType: "classifier" }),
        orRow({ modelId: "openai/wrong-vendor", vendor: "openai" }),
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
        orRow({ modelId: "../escape" }),
        orRow({ modelId: 123 as unknown as string }),
        orRow({ modelId: "openai/bad-bounds", contextWindow: 1000, maxOutputTokens: 1001 }),
        orRow({ modelId: "openai/nan-window", contextWindow: Number.NaN }),
        orRow({ modelId: "openai/inf-window", contextWindow: Number.POSITIVE_INFINITY }),
        orRow({ modelId: "openai/control-name", name: "Bad\u0000Name" }),
        orRow({ modelId: "openai/blank-name", name: "   " }),
        orRow({ modelId: "openai/bad-thinking", thinking: ["low", "low"] }),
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
    const route = mustResolve({ vendor: "openai", endpoint: "https://proxy.tailnet-01.ts.net/v1" });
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
    ["trimmed whitespace", "  GPT-5 Mini  ", "GPT-5 Mini"],
    ["exact 96-character cap", "A".repeat(120), "A".repeat(96)],
    ["trim before 96-character cap", `  ${"B".repeat(96)}  `, "B".repeat(96)],
    [
      "trailing space dropped after 96-character slice",
      `${"C".repeat(95)} trailing`,
      "C".repeat(95),
    ],
    [
      "unpaired high surrogate dropped at 96-character boundary",
      `${"D".repeat(95)}😀`,
      "D".repeat(95),
    ],
  ] as const)("normalizes official model name (%s)", (_label, rawName, expectedName) => {
    const route = mustResolve({ routeId: "openai-responses-v1" });
    const result = shapePiDurableCatalog({
      route,
      rows: [stagedRow({ modelId: "gpt-5", name: rawName })],
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.models[0]?.name).toBe(expectedName);
  });

  it("rejects duplicate surviving IDs and zero surviving rows on official routes as invalid-catalog", () => {
    const route = mustResolve({ routeId: "openai-responses-v1" });
    for (const rows of [
      [
        stagedRow({ modelId: "gpt-5", name: "First" }),
        stagedRow({ modelId: "gpt-5", name: "Second" }),
      ],
      [],
      [
        stagedRow({ modelId: "gpt-legacy", api: "openai-completions" }),
        stagedRow({ modelId: "gpt-image", modelType: "image" }),
      ],
    ]) {
      const result = shapePiDurableCatalog({ route, rows });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("invalid-catalog");
    }
  });

  it("accepts 1 to 32 valid custom-chat-v1 rows including colon-tagged model IDs", () => {
    const route = mustResolve({
      routeId: "custom-chat-v1",
      endpoint: "https://192.168.1.50:8443/v1",
    });
    expect(
      shapePiDurableCatalog({
        route,
        rows: [customRow({ modelId: "qwen2.5-coder:32b", name: "Qwen 2.5 Coder 32B" })],
      }),
    ).toEqual({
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
    ["0 rows", []],
    ["33 rows", Array.from({ length: 33 }, (_, index) => customRow({ modelId: `m-${index}` }))],
    [
      "duplicate modelId",
      [customRow({ modelId: "dup" }), customRow({ modelId: "dup", name: "Other" })],
    ],
    [
      "non-string modelId",
      [customRow({ modelId: "good" }), customRow({ modelId: 123 as unknown as string })],
    ],
    [
      "invalid modelId with leading dash",
      [customRow({ modelId: "good" }), customRow({ modelId: "-bad" })],
    ],
    [
      "invalid modelId exceeding 192 chars",
      [customRow({ modelId: "good" }), customRow({ modelId: "a".repeat(193) })],
    ],
    ["empty ModelName", [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: "" })]],
    [
      "leading whitespace ModelName",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: " Leading" })],
    ],
    [
      "overlong 97-char ModelName",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: "N".repeat(97) })],
    ],
    [
      "control character in ModelName",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", name: "Bad\nName" })],
    ],
    [
      "unknown thinking level",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", thinking: ["low", "turbo"] })],
    ],
    [
      "duplicate thinking level",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", thinking: ["high", "high"] })],
    ],
    [
      "maxOutputTokens exceeding contextWindow",
      [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: 4096, maxOutputTokens: 4097 }),
      ],
    ],
    [
      "zero contextWindow",
      [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: 0, maxOutputTokens: 0 }),
      ],
    ],
    [
      "NaN contextWindow",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", contextWindow: Number.NaN })],
    ],
    [
      "Infinity contextWindow",
      [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: Number.POSITIVE_INFINITY }),
      ],
    ],
    [
      "fractional maxOutputTokens",
      [
        customRow({ modelId: "good" }),
        customRow({ modelId: "bad", contextWindow: 4096, maxOutputTokens: 1024.5 }),
      ],
    ],
    [
      "mismatched declared vendor",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", vendor: "openai" })],
    ],
    [
      "mismatched declared api",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", api: "openai-responses" })],
    ],
    [
      "non-chat modelType",
      [customRow({ modelId: "good" }), customRow({ modelId: "bad", modelType: "embedding" })],
    ],
  ] as const)("fails custom-chat-v1 atomically on %s", (_label, rows) => {
    const route = mustResolve({
      routeId: "custom-chat-v1",
      endpoint: "https://gateway.tailnet-01.ts.net/v1",
    });
    const result = shapePiDurableCatalog({ route, rows });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid-catalog");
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

    const result = shapePiDurableCatalog({ route, rows, priorityModelIds: ["m-134"] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.models).toHaveLength(128);
      expect(result.omittedCount).toBe(7);
      expect(result.models[0]?.modelId).toBe("m-134");
      expect(result.models[1]?.modelId).toBe("m-000");
      expect(result.models[127]?.modelId).toBe("m-126");
      expect(
        UTF8_ENCODER.encode(`${JSON.stringify(result.models)}\n`).byteLength,
      ).toBeLessThanOrEqual(256 * 1024);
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

    for (const input of [
      { route, rows: makeRows(4097) },
      { route, rows: makeRows(131_072) },
      {
        route,
        rows: [stagedRow({ modelId: "m-0" })],
        priorityModelIds: Array.from({ length: 129 }, (_, index) => `p-${index}`),
      },
      { route, rows: [...makeRows(149), stagedRow({ modelId: "m-000000" })] },
    ]) {
      const rejected = shapePiDurableCatalog(input);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.reason).toBe("invalid-catalog");
    }
  });

  it("checks the UTF-8 serialized JSON + newline byte budget and validates optional maxBytes lowering", () => {
    const route = mustResolve({ routeId: "openrouter-chat-v1" });
    const rows = [
      stagedRow({
        modelId: "alpha/model-1",
        name: '日本語モデル "',
        vendor: "openrouter",
        api: "openai-completions",
      }),
      stagedRow({
        modelId: "beta/model-2",
        name: "日本語モデル\\β",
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

    const full = shapePiDurableCatalog({ route, rows, maxBytes: 262_144 });
    expect(full.ok).toBe(true);
    if (!full.ok) return;

    const exactTwoBytes = UTF8_ENCODER.encode(
      `${JSON.stringify(full.models.slice(0, 2))}\n`,
    ).byteLength;

    expect(shapePiDurableCatalog({ route, rows, maxBytes: exactTwoBytes })).toEqual({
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

    for (const invalidBudget of [
      10,
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      262_145,
      "256" as unknown as number,
    ]) {
      const rejected = shapePiDurableCatalog({ route, rows, maxBytes: invalidBudget });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.reason).toBe("invalid-catalog");
    }
  });

  it.each([
    [
      "kimi-coding-chat-candidate-v1",
      "kimi-coding",
      "zai-coding-chat-candidate-v1",
      "kimi-for-coding",
    ],
    ["zai-coding-chat-candidate-v1", "zai", "kimi-coding-chat-candidate-v1", "glm-5"],
  ] as const)(
    "marks requires-qualification route %s traffic-eligible only when listed in qualifiedRoutes",
    (routeId, vendor, otherCandidate, modelId) => {
      const route = mustResolve({ routeId });
      const rowWithExtraFlag = {
        ...stagedRow({ modelId, vendor, api: "openai-completions", modelType: "chat" }),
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
      if (wrongQualification.ok) expect(wrongQualification.trafficEligible).toBe(false);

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
      if (!missingVendor.ok) expect(missingVendor.reason).toBe("invalid-catalog");
    },
  );
});
