import type { EnvironmentId, ProviderInstanceId, TurnTokenUsage } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { GatewayRouteId } from "./catalog.ts";
import type { GatewayImage } from "./gatewayImage.ts";
import type { gatewayRequestErrors } from "./gatewayRequestBody.ts";

export interface GatewayCapabilities {
  readonly text: boolean;
  readonly streaming: boolean;
  readonly functionTools: boolean;
  readonly images: boolean;
  readonly reasoning: "vendor-default";
}

export type GatewayText = { readonly type: "text"; readonly text: string };
export type GatewayMediaPart = GatewayText | GatewayImage;

type GatewayToolCall = {
  readonly type: "tool-call";
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
};

type GatewayToolResult = {
  readonly type: "tool-result";
  readonly callId: string;
  readonly isError?: boolean;
} & (
  | { readonly text: string; readonly parts?: never }
  | { readonly parts: readonly GatewayMediaPart[]; readonly text?: never }
);

type GatewayContinuation = {
  readonly type: "continuation";
  readonly bytes: Redacted.Redacted<Uint8Array>;
};

export type GatewayInputMessage =
  | {
      readonly role: "system" | "developer";
      readonly content: readonly GatewayText[];
      readonly inConversation?: true;
    }
  | {
      readonly role: "user";
      readonly content: readonly (GatewayMediaPart | GatewayToolResult)[];
    }
  | {
      readonly role: "assistant";
      readonly content: readonly (GatewayText | GatewayToolCall | GatewayContinuation)[];
    };

export interface GatewayFunctionTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Schema.JsonObject;
  readonly strict?: boolean;
}

export interface GatewayRequest {
  readonly input: readonly GatewayInputMessage[];
  readonly tools: readonly GatewayFunctionTool[];
  readonly toolChoice?: "auto" | "none" | "required" | { readonly name: string };
  readonly parallelToolCalls?: boolean;
  // Frontends normalize the requested limit against the selected route before opening a stream.
  readonly maxOutputTokens?: number;
  readonly stopSequences?: readonly string[];
}

// Totals include their cache or reasoning subsets. An absent counter stays unknown.
export type GatewayUsage = Partial<
  Pick<
    TurnTokenUsage,
    "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationTokens" | "reasoningTokens"
  >
>;

export type GatewayFailure =
  | {
      readonly code:
        | "invalid-input"
        | "unsupported-input"
        | "unsupported-image-placement"
        | "unsupported-image-detail"
        | "unsupported-media-type"
        | "image-tool-error"
        | "media-budget-exceeded"
        | keyof typeof gatewayRequestErrors
        | "route-unavailable"
        | "missing-credential"
        | "authentication"
        | "entitlement"
        | "upstream-unavailable"
        | "upstream-overloaded"
        | "invalid-upstream-response"
        | "timeout";
    }
  | { readonly code: "rate-limited"; readonly retryAfterSeconds?: number };

export type GatewayTerminalEvent =
  | ({
      readonly type: "completed";
      readonly usage?: GatewayUsage;
    } & (
      | { readonly stopReason: "end-turn" | "tool-calls" | "max-output-tokens" }
      | { readonly stopReason: "stop-sequence"; readonly stopSequence: string }
    ))
  | { readonly type: "failed"; readonly failure: GatewayFailure };

export type GatewayEvent =
  | { readonly type: "text-start"; readonly index: number }
  | { readonly type: "text-delta"; readonly index: number; readonly text: string }
  | {
      readonly type: "tool-call-start";
      readonly index: number;
      readonly callId: string;
      readonly name: string;
    }
  | { readonly type: "tool-arguments-delta"; readonly index: number; readonly partialJson: string }
  | { readonly type: "block-end"; readonly index: number }
  | (GatewayContinuation & { readonly index: number })
  | GatewayTerminalEvent;

// The consumer drains the stream in the acquisition scope. Interruption releases the upstream.
// Once acquired, a successful or failed exchange ends with one terminal event.
export type GatewayUpstream = (
  routeId: GatewayRouteId,
  apiKey: Redacted.Redacted<string>,
  request: GatewayRequest,
) => Effect.Effect<Stream.Stream<GatewayEvent>, GatewayFailure, Scope.Scope>;

export interface GatewayContinuationBinding {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly routeId: GatewayRouteId;
  readonly toolCallIds: readonly string[];
}

export interface GatewayContinuationCodec {
  readonly seal: (
    binding: GatewayContinuationBinding,
    bytes: GatewayContinuation["bytes"],
  ) => Effect.Effect<string, GatewayFailure>;
  readonly open: (
    binding: GatewayContinuationBinding,
    carrier: string,
  ) => Effect.Effect<GatewayContinuation["bytes"], GatewayFailure>;
}
