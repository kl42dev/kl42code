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
const ADMIN_PROBE_TIMEOUT = "5 seconds";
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
}

export interface OmlxListedModel {
  readonly id: string;
  readonly ownedBy?: string | undefined;
}

export interface OmlxAdminModel {
  readonly id: string;
  readonly canonicalId?: string | undefined;
  readonly alias?: string | undefined;
  readonly type?: string | undefined;
  readonly engine?: string | undefined;
  readonly sizeGb?: number | undefined;
  readonly loaded?: boolean | undefined;
  readonly pinned?: boolean | undefined;
  readonly contextLength?: number | undefined;
}

export interface OmlxAdminServerInfo {
  readonly version?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly headless?: boolean | undefined;
}

export interface OmlxAdminStats {
  readonly activeRequests?: number | undefined;
  readonly processRssGb?: number | undefined;
  readonly systemTotalGb?: number | undefined;
  readonly systemFreeGb?: number | undefined;
  readonly maxModelMemoryGb?: number | undefined;
  readonly ssdCacheUsedGb?: number | undefined;
  readonly ssdCacheMaxGb?: number | undefined;
}

export interface OmlxServerProbeResult {
  readonly models: ReadonlyArray<OmlxListedModel>;
  readonly adminAvailable: boolean;
  readonly adminModels?: ReadonlyArray<OmlxAdminModel> | undefined;
  readonly serverInfo?: OmlxAdminServerInfo | undefined;
  readonly stats?: OmlxAdminStats | undefined;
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

function parseOmlxAdminServerInfo(raw: unknown): OmlxAdminServerInfo | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const version = readString(record, "server_version", "version");
  const host = readString(record, "host");
  const port = readNumber(record, "port");
  const headless = readBoolean(record, "headless");
  if (version === undefined && host === undefined && port === undefined && headless === undefined) {
    return undefined;
  }
  return {
    ...(version !== undefined ? { version } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(headless !== undefined ? { headless } : {}),
  };
}

function parseOmlxAdminModels(raw: unknown): ReadonlyArray<OmlxAdminModel> | undefined {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.models)
      ? (asRecord(raw)?.models as ReadonlyArray<unknown>)
      : Array.isArray(asRecord(raw)?.data)
        ? (asRecord(raw)?.data as ReadonlyArray<unknown>)
        : undefined;
  if (!list) return undefined;
  const parsed: Array<OmlxAdminModel> = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const id = readString(record, "model_id", "id", "canonical_id", "alias");
    if (!id) continue;
    const canonicalId = readString(record, "canonical_id");
    const alias = readString(record, "alias");
    const type = readString(record, "type", "model_type");
    const engine = readString(record, "engine");
    const sizeGb = readNumber(record, "size_gb");
    const loaded = readBoolean(record, "loaded", "is_loaded");
    const pinned = readBoolean(record, "pinned", "is_pinned");
    const contextLength = readNumber(record, "context_length", "max_context_length");
    parsed.push({
      id,
      ...(canonicalId !== undefined ? { canonicalId } : {}),
      ...(alias !== undefined ? { alias } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(sizeGb !== undefined ? { sizeGb } : {}),
      ...(loaded !== undefined ? { loaded } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
    });
  }
  return parsed;
}

function parseOmlxAdminStats(raw: unknown): OmlxAdminStats | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const memory = asRecord(record.memory);
  const runtimeCache = asRecord(record.runtime_cache);
  const activeRequests = readNumber(record, "active_requests");
  const processRssGb = memory ? readNumber(memory, "process_rss_gb") : undefined;
  const systemTotalGb = memory ? readNumber(memory, "system_total_gb") : undefined;
  const systemFreeGb = memory ? readNumber(memory, "system_free_gb") : undefined;
  const maxModelMemoryGb = memory ? readNumber(memory, "max_model_memory_gb") : undefined;
  const ssdCacheUsedGb = runtimeCache ? readNumber(runtimeCache, "ssd_cache_used_gb") : undefined;
  const ssdCacheMaxGb = runtimeCache ? readNumber(runtimeCache, "ssd_cache_max_gb") : undefined;
  if (
    activeRequests === undefined &&
    processRssGb === undefined &&
    systemTotalGb === undefined &&
    systemFreeGb === undefined &&
    maxModelMemoryGb === undefined &&
    ssdCacheUsedGb === undefined &&
    ssdCacheMaxGb === undefined
  ) {
    return undefined;
  }
  return {
    ...(activeRequests !== undefined ? { activeRequests } : {}),
    ...(processRssGb !== undefined ? { processRssGb } : {}),
    ...(systemTotalGb !== undefined ? { systemTotalGb } : {}),
    ...(systemFreeGb !== undefined ? { systemFreeGb } : {}),
    ...(maxModelMemoryGb !== undefined ? { maxModelMemoryGb } : {}),
    ...(ssdCacheUsedGb !== undefined ? { ssdCacheUsedGb } : {}),
    ...(ssdCacheMaxGb !== undefined ? { ssdCacheMaxGb } : {}),
  };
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
  return request;
}

const executeJsonRequest = Effect.fn("OmlxClient.executeJsonRequest")(function* (
  connection: OmlxConnection,
  request: HttpClientRequest.HttpClientRequest,
  timeout: typeof MODELS_PROBE_TIMEOUT | typeof ADMIN_PROBE_TIMEOUT | typeof GENERATE_TIMEOUT,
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
          cause,
        }),
    ),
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
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  if (response.status === 401 || response.status === 403) {
    const apiMessage = decodeOpenAiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message?.trim() : undefined,
    );
    return yield* new OmlxRequestError({
      kind: "auth",
      status: response.status,
      detail: apiMessage
        ? `oMLX server rejected the API key: ${apiMessage}`
        : `oMLX server at ${connection.baseUrl} rejected the API key (HTTP ${response.status}).`,
    });
  }
  if (response.status < 200 || response.status >= 300) {
    const apiMessage = decodeOpenAiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message?.trim().slice(0, 300) : undefined,
    );
    return yield* new OmlxRequestError({
      kind: "http",
      status: response.status,
      detail: apiMessage
        ? `oMLX server returned HTTP ${response.status}: ${apiMessage}`
        : `oMLX server at ${connection.baseUrl} returned HTTP ${response.status}.`,
    });
  }
  return body;
});

const fetchOptionalAdminJson = <A>(
  connection: OmlxConnection,
  path: string,
  parse: (raw: unknown) => A | undefined,
): Effect.Effect<A | undefined, never, HttpClient.HttpClient> =>
  executeJsonRequest(connection, buildRequest(connection, "GET", path), ADMIN_PROBE_TIMEOUT).pipe(
    Effect.map((body) => parse(body)),
    Effect.orElseSucceed(() => undefined),
  );

export const probeOmlxServer = Effect.fn("OmlxClient.probeOmlxServer")(function* (
  connection: OmlxConnection,
): Effect.fn.Return<OmlxServerProbeResult, OmlxRequestError, HttpClient.HttpClient> {
  const modelsRequest = buildRequest(connection, "GET", "/v1/models");
  const [modelsBody, serverInfo, adminModels, stats] = yield* Effect.all(
    [
      executeJsonRequest(connection, modelsRequest, MODELS_PROBE_TIMEOUT),
      fetchOptionalAdminJson(connection, "/admin/api/server-info", parseOmlxAdminServerInfo),
      fetchOptionalAdminJson(connection, "/admin/api/models", parseOmlxAdminModels),
      fetchOptionalAdminJson(connection, "/admin/api/stats", parseOmlxAdminStats),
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
    models.push({
      id,
      ...(ownedBy ? { ownedBy } : {}),
    });
  }

  const adminAvailable =
    serverInfo !== undefined || adminModels !== undefined || stats !== undefined;

  return {
    models,
    adminAvailable,
    ...(adminModels !== undefined ? { adminModels } : {}),
    ...(serverInfo !== undefined ? { serverInfo } : {}),
    ...(stats !== undefined ? { stats } : {}),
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
