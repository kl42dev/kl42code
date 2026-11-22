import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

export const DEFAULT_OMLX_SERVER_URL = "http://127.0.0.1:8000";

const MODELS_PROBE_TIMEOUT = "8 seconds";
const STATUS_PROBE_TIMEOUT = "5 seconds";
const GENERATE_TIMEOUT = "2 minutes";

export interface NormalizedOmlxServerUrl {
  /** Normalized root URL without trailing slash or `/v1` suffix, suitable for `ANTHROPIC_BASE_URL`. */
  readonly baseUrl: string;
  readonly origin: string;
  readonly host: string;
  readonly isLoopback: boolean;
}

const OMLX_SUFFIX_PATTERN =
  /\/(?:v1\/(?:messages|chat\/completions|completions|models)|v1|admin(?:\/api)?)$/i;

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(normalized)
  );
}

/**
 * Normalizes an oMLX server URL. Accepts a bare origin (`http://mac-studio.local:8000`),
 * a reverse-proxy prefix, or an OpenAI/Anthropic base URL ending in `/v1` or `/v1/messages`.
 */
export function normalizeOmlxServerUrl(raw: string | undefined): NormalizedOmlxServerUrl | null {
  const trimmed = (raw ?? "").trim() || DEFAULT_OMLX_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  let pathname = parsed.pathname.replace(/\/+$/, "");
  pathname = pathname.replace(OMLX_SUFFIX_PATTERN, "");
  pathname = pathname.replace(/\/+$/, "");
  const baseUrl = `${parsed.origin}${pathname}`;
  return {
    baseUrl,
    origin: parsed.origin,
    host: parsed.host,
    isLoopback: isLoopbackHost(parsed.hostname),
  };
}

export interface OmlxConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers?: ReadonlyArray<readonly [string, string]>;
}

/** The one endpoint, credential and header set an oMLX instance uses for every request. */
export interface ResolvedOmlxConnection {
  /** `null` when the configured URL is unusable. */
  readonly url: NormalizedOmlxServerUrl | null;
  readonly apiKey: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
}

/** `ANTHROPIC_CUSTOM_HEADERS` format: one `Name: value` per line, as Claude Code reads it. */
export function parseOmlxCustomHeaders(raw: string | undefined): Array<readonly [string, string]> {
  const headers: Array<readonly [string, string]> = [];
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim();
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
      headers.push([name, line.slice(separator + 1).trim()]);
    }
  }
  return headers;
}

export interface OmlxListedModel {
  readonly id: string;
  readonly ownedBy?: string | undefined;
  readonly modelType?: string | undefined;
}

/** A physical model from `/v1/models/status`; `/v1/models` lists it under its alias when set. */
export interface OmlxModelStatus {
  readonly id: string;
  readonly alias?: string | undefined;
  readonly modelType?: string | undefined;
  readonly loaded?: boolean | undefined;
  readonly pinned?: boolean | undefined;
}

/** `/api/status`; memory figures are bytes. */
export interface OmlxServerStatus {
  readonly version?: string | undefined;
  readonly modelMemoryUsed?: number | undefined;
  readonly modelMemoryMax?: number | undefined;
}

export interface OmlxServerProbeResult {
  readonly models: ReadonlyArray<OmlxListedModel>;
  readonly statusModels?: ReadonlyArray<OmlxModelStatus> | undefined;
  readonly status?: OmlxServerStatus | undefined;
}

export type OmlxRequestErrorKind = "auth" | "unreachable" | "http" | "timeout" | "invalid_response";

export class OmlxRequestError extends Schema.TaggedError<OmlxRequestError>()("OmlxRequestError", {
  kind: Schema.Literals(["auth", "unreachable", "http", "timeout", "invalid_response"]),
  status: Schema.optionalKey(Schema.Number),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const OpenAiModelListSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      owned_by: Schema.optional(Schema.NullOr(Schema.String)),
      model_type: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const OpenAiErrorBodySchema = Schema.Struct({
  error: Schema.Struct({
    message: Schema.optional(Schema.String),
  }),
});

const OpenAiChatCompletionSchema = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.NullOr(Schema.String),
      message: Schema.Struct({
        content: Schema.NullOr(Schema.String),
      }),
    }),
  ),
});

const decodeOpenAiErrorBody = Schema.decodeUnknownOption(OpenAiErrorBodySchema);
const decodeOpenAiModelList = Schema.decodeUnknownEffect(OpenAiModelListSchema);
const decodeOpenAiChatCompletion = Schema.decodeUnknownEffect(OpenAiChatCompletionSchema);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function readNumber(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readBoolean(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function parseOmlxServerStatus(raw: unknown): OmlxServerStatus | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const version = readString(record, "version");
  const modelMemoryUsed = readNumber(record, "model_memory_used");
  const modelMemoryMax = readNumber(record, "model_memory_max");
  return {
    ...(version !== undefined ? { version } : {}),
    ...(modelMemoryUsed !== undefined ? { modelMemoryUsed } : {}),
    ...(modelMemoryMax !== undefined ? { modelMemoryMax } : {}),
  };
}

function parseOmlxModelStatuses(raw: unknown): ReadonlyArray<OmlxModelStatus> | undefined {
  const list = asRecord(raw)?.models;
  if (!Array.isArray(list)) return undefined;
  const parsed: Array<OmlxModelStatus> = [];
  for (const entry of list) {
    const record = asRecord(entry);
    const id = record && readString(record, "id");
    if (!record || !id) continue;
    const alias = readString(record, "model_alias");
    const modelType = readString(record, "model_type");
    const loaded = readBoolean(record, "loaded");
    const pinned = readBoolean(record, "pinned");
    parsed.push({
      id,
      ...(alias !== undefined ? { alias } : {}),
      ...(modelType !== undefined ? { modelType } : {}),
      ...(loaded !== undefined ? { loaded } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
    });
  }
  return parsed;
}

function buildRequest(
  connection: OmlxConnection,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): HttpClientRequest.HttpClientRequest {
  const url = `${connection.baseUrl}${path}`;
  let request =
    method === "POST"
      ? HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body))
      : HttpClientRequest.get(url);
  if (connection.apiKey.trim().length > 0) {
    request = HttpClientRequest.bearerToken(request, connection.apiKey.trim());
  }
  for (const [name, value] of connection.headers ?? []) {
    request = HttpClientRequest.setHeader(request, name, value);
  }
  return request;
}

const truncatedApiMessage = (body: unknown): string | undefined =>
  decodeOpenAiErrorBody(body).pipe((option) =>
    option._tag === "Some" ? option.value.error.message?.trim().slice(0, 300) : undefined,
  );

const executeJsonRequest = Effect.fn("OmlxClient.executeJsonRequest")(
  function* (
    connection: OmlxConnection,
    request: HttpClientRequest.HttpClientRequest,
    _timeout: typeof MODELS_PROBE_TIMEOUT | typeof STATUS_PROBE_TIMEOUT | typeof GENERATE_TIMEOUT,
  ) {
    const http = yield* HttpClient.HttpClient;
    const response: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
      // A redirect could carry an API key to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(
        (cause) =>
          new OmlxRequestError({
            kind: "unreachable",
            detail: `Could not reach oMLX server at ${connection.baseUrl}. Verify oMLX is running and accessible from this environment.`,
            // The request object would carry custom header values, which are not redacted.
            cause: cause.message,
          }),
      ),
    );
    const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
    if (response.status === 401 || response.status === 403) {
      const apiMessage = truncatedApiMessage(body);
      return yield* new OmlxRequestError({
        kind: "auth",
        status: response.status,
        detail: apiMessage
          ? `oMLX server rejected the API key: ${apiMessage}`
          : `oMLX server at ${connection.baseUrl} rejected the API key (HTTP ${response.status}).`,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      const apiMessage = truncatedApiMessage(body);
      return yield* new OmlxRequestError({
        kind: "http",
        status: response.status,
        detail: apiMessage
          ? `oMLX server returned HTTP ${response.status}: ${apiMessage}`
          : `oMLX server at ${connection.baseUrl} returned HTTP ${response.status}.`,
      });
    }
    return body;
  },
  // Headers can arrive long before a stalled body, so the deadline covers both.
  (effect, connection, _request, timeout) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new OmlxRequestError({
              kind: "timeout",
              detail: `Timed out waiting for oMLX server at ${connection.baseUrl}.`,
            }),
          ),
      }),
    ),
);

const fetchOptionalJson = <A>(
  connection: OmlxConnection,
  path: string,
  parse: (raw: unknown) => A | undefined,
): Effect.Effect<A | undefined, never, HttpClient.HttpClient> =>
  executeJsonRequest(connection, buildRequest(connection, "GET", path), STATUS_PROBE_TIMEOUT).pipe(
    Effect.map((body) => parse(body)),
    Effect.orElseSucceed(() => undefined),
  );

export const probeOmlxServer = Effect.fn("OmlxClient.probeOmlxServer")(function* (
  connection: OmlxConnection,
): Effect.fn.Return<OmlxServerProbeResult, OmlxRequestError, HttpClient.HttpClient> {
  const modelsRequest = buildRequest(connection, "GET", "/v1/models");
  const [modelsBody, statusModels, status] = yield* Effect.all(
    [
      executeJsonRequest(connection, modelsRequest, MODELS_PROBE_TIMEOUT),
      fetchOptionalJson(connection, "/v1/models/status", parseOmlxModelStatuses),
      fetchOptionalJson(connection, "/api/status", parseOmlxServerStatus),
    ],
    { concurrency: "unbounded" },
  );

  const decoded = yield* decodeOpenAiModelList(modelsBody).pipe(
    Effect.mapError(
      (cause) =>
        new OmlxRequestError({
          kind: "invalid_response",
          detail: `oMLX server at ${connection.baseUrl} returned an unreadable /v1/models response.`,
          cause,
        }),
    ),
  );

  const seen = new Set<string>();
  const models: Array<OmlxListedModel> = [];
  for (const entry of decoded.data) {
    const id = entry.id.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const ownedBy = entry.owned_by?.trim();
    const modelType = entry.model_type?.trim();
    models.push({
      id,
      ...(ownedBy ? { ownedBy } : {}),
      ...(modelType ? { modelType } : {}),
    });
  }

  return {
    models,
    ...(statusModels !== undefined ? { statusModels } : {}),
    ...(status !== undefined ? { status } : {}),
  };
});

export const generateOmlxText = Effect.fn("OmlxClient.generateOmlxText")(function* (input: {
  readonly connection: OmlxConnection;
  readonly model: string;
  readonly prompt: string;
}): Effect.fn.Return<string, OmlxRequestError, HttpClient.HttpClient> {
  const request = buildRequest(input.connection, "POST", "/v1/chat/completions", {
    model: input.model,
    messages: [{ role: "user", content: input.prompt }],
  });
  const body = yield* executeJsonRequest(input.connection, request, GENERATE_TIMEOUT);
  const decoded = yield* decodeOpenAiChatCompletion(body).pipe(
    Effect.mapError(
      (cause) =>
        new OmlxRequestError({
          kind: "invalid_response",
          detail: `oMLX server at ${input.connection.baseUrl} returned an unreadable completion response.`,
          cause,
        }),
    ),
  );
  const choice = decoded.choices[0];
  const text = choice?.message.content?.trim();
  if (choice?.finish_reason === "length") {
    return yield* new OmlxRequestError({
      kind: "invalid_response",
      detail: `oMLX model '${input.model}' stopped before finishing its reply.`,
    });
  }
  if (!text) {
    return yield* new OmlxRequestError({
      kind: "invalid_response",
      detail: `oMLX model '${input.model}' returned an empty reply.`,
    });
  }
  return text;
});
