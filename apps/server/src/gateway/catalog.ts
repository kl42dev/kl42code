import * as Context from "effect/Context";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { GatewayCapabilities } from "./exchange.ts";

export interface GatewayImageCapabilities {
  readonly attachments: boolean;
  readonly toolResults: boolean;
}

const disabledImages = Object.freeze({ attachments: false, toolResults: false });

export class GatewayRouteUnavailable extends Schema.TaggedError<
  GatewayRouteUnavailable,
  { readonly brand: unique symbol }
>()("GatewayRouteUnavailable", {}) {
  override get message(): string {
    return "The requested model is unavailable for this gateway preset.";
  }
}

const gatewayV1 = {
  capabilities: {
    text: true,
    streaming: true,
    functionTools: true,
    images: false,
    reasoning: "vendor-default",
  } satisfies GatewayCapabilities,
  imageCapabilities: disabledImages,
  authHeader: "authorization",
  authScheme: "Bearer",
  unverified: [
    "plan-entitlement",
    "upstream-header-requirements",
    "native-harness-and-upstream-compatibility",
    "reasoning-continuation",
    "usage-and-billing",
  ],
} as const;

// omp/packages/ai/src/providers/anthropic-headers.ts:246 and omp/packages/catalog/src/compat/anthropic.ts:30.
const messages = {
  wire: "messages",
  anthropicVersion: "2023-06-01",
} as const;

// OMP 5430519b0512 models.json bundles both Kimi SKUs with kimiApiFormat=anthropic.
// omp/packages/ai/src/providers/kimi.ts:6, :41 and registry/oauth/kimi.ts:61 pin the URL and observed header names.
const kimiCode = {
  ...messages,
  vendor: "kimi",
  origin: "https://api.kimi.com",
  path: "/coding/v1/messages",
  credentialSlot: "model-gateway-kimi",
  contextWindow: 1_048_576,
  maxOutputTokens: 131_072,
  observedClientHeaderNames: [
    "user-agent",
    "x-msh-platform",
    "x-msh-version",
    "x-msh-device-name",
    "x-msh-device-model",
    "x-msh-os-version",
    "x-msh-device-id",
  ],
} as const;

// omp/packages/catalog/src/compat/rules/auth/zai.kdl:1 and providers/zai.kdl:16.
const zaiCoding = {
  vendor: "glm",
  origin: "https://api.z.ai",
  credentialSlot: "model-gateway-glm",
  contextWindow: 1_000_000,
  maxOutputTokens: 131_072,
} as const;

export const gatewayRoutes = [
  // omp/packages/catalog/src/compat/rules/providers/kimi-code.kdl:64.
  {
    ...gatewayV1,
    ...kimiCode,
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    upstreamModel: "k3.1-pro",
    isDefault: true,
  },
  // omp/packages/catalog/src/compat/rules/providers/kimi-code.kdl:72.
  {
    ...gatewayV1,
    ...kimiCode,
    id: "kimi-k3.1-pro-highspeed",
    name: "Kimi K3.1 Pro Highspeed",
    upstreamModel: "k3.1-pro-highspeed",
    isDefault: false,
  },
  // omp/packages/catalog/src/compat/rules/providers/zai.kdl:17 and omp/packages/ai/src/providers/anthropic-client.ts:211.
  {
    ...gatewayV1,
    ...zaiCoding,
    ...messages,
    id: "glm-5.3",
    name: "GLM-5.3",
    path: "/api/anthropic/v1/messages",
    upstreamModel: "glm-5.3",
    isDefault: true,
  },
  // omp/packages/catalog/src/compat/rules/providers/zai.kdl:28 and runtime/behavior.kdl:291.
  {
    ...gatewayV1,
    ...zaiCoding,
    id: "glm-5.3-flash",
    name: "GLM-5.3 Flash",
    path: "/api/coding/paas/v4/chat/completions",
    wire: "chat-completions",
    upstreamModel: "glm-5.3-flash",
    isDefault: false,
  },
] as const;

export type GatewayRoute = (typeof gatewayRoutes)[number];
export type GatewayRouteId = GatewayRoute["id"];
export type GatewayVendor = GatewayRoute["vendor"];

export function gatewayImageCapabilities(
  route: GatewayRoute,
  override?: GatewayImageCapabilities,
): GatewayImageCapabilities {
  return route.id === "glm-5.3" ? disabledImages : (override ?? route.imageCapabilities);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

deepFreeze(gatewayRoutes);

const gatewayRoutesById: ReadonlyMap<string, GatewayRoute> = new Map(
  gatewayRoutes.map((route) => [route.id, route]),
);

// Tests can substitute a loopback destination in the Effect context.
export const GatewayUpstreamDestination = Context.Reference<(route: GatewayRoute) => URL>(
  "t3/gateway/GatewayUpstreamDestination",
  { defaultValue: () => (route) => new URL(route.path, route.origin) },
);

export function findGatewayRouteById(
  id: string,
): Result.Result<GatewayRoute, GatewayRouteUnavailable> {
  if (typeof id !== "string") return Result.fail(new GatewayRouteUnavailable());
  const route = gatewayRoutesById.get(id);
  return route === undefined ? Result.fail(new GatewayRouteUnavailable()) : Result.succeed(route);
}

export function findGatewayRoute(
  preset: GatewayVendor,
  alias: string,
): Result.Result<GatewayRoute, GatewayRouteUnavailable> {
  const route = gatewayRoutes.find(
    (candidate) => candidate.vendor === preset && candidate.id === alias,
  );
  return route === undefined ? Result.fail(new GatewayRouteUnavailable()) : Result.succeed(route);
}
