import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { findGatewayRoute, gatewayRoutes, GatewayRouteUnavailable } from "./catalog.ts";

describe("gateway route catalog", () => {
  it.each([
    [
      "kimi",
      "kimi-k3.1-pro",
      "https://api.kimi.com",
      "/coding/v1/messages",
      "messages",
      "k3.1-pro",
    ],
    [
      "kimi",
      "kimi-k3.1-pro-highspeed",
      "https://api.kimi.com",
      "/coding/v1/messages",
      "messages",
      "k3.1-pro-highspeed",
    ],
    ["glm", "glm-5.3", "https://api.z.ai", "/api/anthropic/v1/messages", "messages", "glm-5.3"],
    [
      "glm",
      "glm-5.3-flash",
      "https://api.z.ai",
      "/api/coding/paas/v4/chat/completions",
      "chat-completions",
      "glm-5.3-flash",
    ],
  ] as const)(
    "resolves %s/%s to the pinned coding endpoint",
    (vendor, id, origin, path, wire, model) => {
      const route = Result.getOrThrow(findGatewayRoute(vendor, id));
      expect(route).toMatchObject({
        id,
        vendor,
        origin,
        path,
        wire,
        upstreamModel: model,
        credentialSlot: vendor === "kimi" ? "model-gateway-kimi" : "model-gateway-glm",
        authHeader: "authorization",
        authScheme: "Bearer",
        maxOutputTokens: 131_072,
        capabilities: {
          text: true,
          streaming: true,
          functionTools: true,
          images: false,
          reasoning: "vendor-default",
        },
        imageCapabilities: { attachments: false, toolResults: false },
      });
      if (route.wire === "messages") expect(route.anthropicVersion).toBe("2023-06-01");
      expect(route.unverified).toContain("plan-entitlement");
    },
  );

  it.each([
    ["kimi", "kimi-k3.1"],
    ["kimi", "KIMI-K3.1-PRO"],
    ["kimi", "k3.1-pro"],
    ["kimi", "kimi-k3.1-pro "],
    ["kimi", "glm-5.3"],
    ["glm", "glm-5.3-fl"],
    ["glm", "GLM-5.3"],
    ["glm", "zai/glm-5.3"],
    ["glm", "unknown"],
    ["glm", ""],
  ] as const)("rejects %s/%j without substituting a route", (vendor, alias) => {
    const result = findGatewayRoute(vendor, alias);
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(GatewayRouteUnavailable);
  });

  it("lists each alias once with one explicit default per vendor", () => {
    expect(gatewayRoutes.map((route) => route.id)).toEqual([
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed",
      "glm-5.3",
      "glm-5.3-flash",
    ]);
    expect(gatewayRoutes.filter((route) => route.isDefault).map((route) => route.id)).toEqual([
      "kimi-k3.1-pro",
      "glm-5.3",
    ]);
  });

  it("deeply freezes the catalog table and every route row at module load", () => {
    expect(Object.isFrozen(gatewayRoutes)).toBe(true);
    for (const route of gatewayRoutes) {
      expect(Object.isFrozen(route)).toBe(true);
      expect(Object.isFrozen(route.capabilities)).toBe(true);
      expect(Object.isFrozen(route.imageCapabilities)).toBe(true);
      expect(Object.isFrozen(route.unverified)).toBe(true);
      if ("observedClientHeaderNames" in route) {
        expect(Object.isFrozen(route.observedClientHeaderNames)).toBe(true);
      }
      expect(() => {
        (route as { origin: string }).origin = "https://altered.invalid";
      }).toThrow(TypeError);
    }
  });
});
