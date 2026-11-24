import * as Context from "effect/Context";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { GatewayFailure } from "./exchange.ts";
import { containsTypedImagePart } from "./gatewayImage.ts";

const MiB = 1024 * 1024;
export const MAX_GATEWAY_REQUEST_BYTES = 4 * MiB;

const MAX_JSON_DEPTH = 64;
const MAX_JSON_TOKENS = 100_000;
const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));
const isJsonObject = Schema.is(Schema.JsonObject);
const invalidInput = { code: "invalid-input" } as const;

export const gatewayRequestErrors = {
  "request-too-large": [
    413,
    "invalid_request_error",
    "invalid_request_error",
    "request_too_large",
    "Request is too large.",
  ],
  "unsupported-content-encoding": [
    415,
    "invalid_request_error",
    "invalid_request_error",
    "unsupported_content_encoding",
    "Content encoding is unsupported.",
  ],
  "request-body-timeout": [
    408,
    "invalid_request_error",
    "invalid_request_error",
    "request_body_timeout",
    "Request body timed out.",
  ],
  "local-overload": [
    503,
    "server_error",
    "api_error",
    "local_overload",
    "The gateway request buffer is full.",
  ],
} as const;

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function checkJsonStructure(text: string): boolean {
  const frames: (Set<string> | undefined)[] = [];
  let tokens = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (isJsonWhitespace(code)) continue;
    if (++tokens > MAX_JSON_TOKENS) return false;
    if (code === 0x7b || code === 0x5b) {
      if (frames.length === MAX_JSON_DEPTH) return false;
      frames.push(code === 0x7b ? new Set() : undefined);
    } else if (code === 0x7d || code === 0x5d) {
      if (frames.length === 0 || (frames.pop() !== undefined) !== (code === 0x7d)) return false;
    } else if (code === 0x22) {
      const start = index;
      let escaped = false;
      while (++index < text.length) {
        const next = text.charCodeAt(index);
        if (next === 0x22) break;
        if (next === 0x5c) {
          escaped = true;
          index++;
        }
      }
      if (index >= text.length) return false;
      const keys = frames.at(-1);
      if (keys !== undefined) {
        let suffix = index + 1;
        while (isJsonWhitespace(text.charCodeAt(suffix))) suffix++;
        if (text.charCodeAt(suffix) === 0x3a) {
          const key = escaped
            ? (JSON.parse(text.slice(start, index + 1)) as string)
            : text.slice(start + 1, index);
          if (keys.has(key)) return false;
          keys.add(key);
        }
      }
    } else if (code !== 0x2c && code !== 0x3a) {
      // JSON.parse checks the scalar syntax after this structural budget check.
      while (index + 1 < text.length) {
        const next = text.charCodeAt(index + 1);
        if (isJsonWhitespace(next) || '{}[],:"'.includes(text.charAt(index + 1))) break;
        index++;
      }
    }
  }
  return frames.length === 0;
}

export function decodeGatewayRequestJson(text: string): Result.Result<Schema.Json, GatewayFailure> {
  try {
    if (checkJsonStructure(text)) {
      const decoded = decodeJson(text);
      if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
    }
  } catch {
    // Escaped keys are decoded inside the precheck to detect duplicate spellings.
  }
  return Result.fail(invalidInput);
}

export function decodeGatewayToolArguments(
  text: string,
): Result.Result<Schema.JsonObject, GatewayFailure> {
  const decoded = decodeGatewayRequestJson(text);
  if (Result.isFailure(decoded) || !isJsonObject(decoded.success)) return Result.fail(invalidInput);
  return containsTypedImagePart(decoded.success)
    ? Result.fail({ code: "unsupported-image-placement" })
    : Result.succeed(decoded.success);
}

export function encodeGatewayRequestBody(
  body: unknown,
  maxBytes: number,
): Result.Result<Buffer, GatewayFailure> {
  try {
    const json = JSON.stringify(body);
    if (json === undefined) return Result.fail(invalidInput);
    if (Buffer.byteLength(json, "utf8") > Math.min(maxBytes, MAX_GATEWAY_REQUEST_BYTES)) {
      return Result.fail({ code: "request-too-large" });
    }
    return Result.succeed(Buffer.from(json, "utf8"));
  } catch {
    return Result.fail(invalidInput);
  }
}

function preparationBytes(inputBytes: number): number {
  // Covers body storage, decoded strings, the bounded JSON tree, one image and outbound serialization.
  return 128 * 1024 + 12 * inputBytes + Math.min(32 * inputBytes, 16 * MiB);
}

export const GatewayRequestBufferLimit = Context.Reference<number>(
  "t3/gateway/GatewayRequestBufferLimit",
  { defaultValue: () => 4 * preparationBytes(MAX_GATEWAY_REQUEST_BYTES) + 4 * MiB },
);

export interface GatewayRequestReservation {
  readonly grow: (readBytes: number) => boolean;
  readonly transfer: (encodedBytes: number) => (() => void) | undefined;
  readonly release: () => void;
}

export function createGatewayRequestBudget(limit: number) {
  let reserved = 0;
  return {
    reserve(declaredBytes: number): GatewayRequestReservation | undefined {
      let bytes = 0;
      let transferred = false;
      function resize(next: number): boolean {
        const delta = next - bytes;
        if (reserved + delta > limit) return false;
        reserved += delta;
        bytes = next;
        return true;
      }
      if (!resize(preparationBytes(declaredBytes))) return undefined;
      return {
        grow(readBytes) {
          return (
            !transferred &&
            bytes > 0 &&
            (readBytes <= declaredBytes || resize(preparationBytes(readBytes)))
          );
        },
        transfer(encodedBytes) {
          if (transferred || bytes === 0 || !resize(encodedBytes)) return undefined;
          transferred = true;
          return () => {
            resize(0);
          };
        },
        release() {
          if (!transferred) resize(0);
        },
      };
    },
  };
}
