import {
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
  ConnectRegistrySpaceForbiddenError,
  WsConnectClosedLibraryError,
} from "@t3tools/contracts/connectRegistry";
import { WsConnectErrorCode } from "@t3tools/contracts/wsConnectAuth";
import { normalizeWsConnectUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const ErrorCode = Schema.Union([
  WsConnectErrorCode,
  WsConnectClosedLibraryError.fields.code,
  ConnectRegistrySpaceForbiddenError.fields.code,
  ConnectRegistryNotFoundError.fields.code,
  ConnectRegistryLimitExceededError.fields.code,
]);

export class WsConnectRequestError extends Schema.TaggedError<WsConnectRequestError>()(
  "WsConnectRequestError",
  {
    status: Schema.Union([Schema.Number, Schema.Literals(["unavailable", "invalidResponse"])]),
    code: Schema.optionalKey(ErrorCode),
    retryAfterSeconds: Schema.optionalKey(Schema.Number),
  },
) {}

export const isWsConnectRequestError = Schema.is(WsConnectRequestError);
const decodeError = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ code: ErrorCode })),
);

async function readErrorCode(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return decodeError(body + decoder.decode()).code;
      bytes += chunk.value.byteLength;
      if (bytes > 1_024) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

export function requestBody<A>(schema: Schema.Decoder<A>, input: A): string {
  const parsed = Schema.decodeUnknownOption(schema)(input);
  if (Option.isNone(parsed)) throw new WsConnectRequestError({ status: 400 });
  return JSON.stringify(parsed.value);
}

export function jsonResponse<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownSync(schema);
  return async (response: Response) => decode(await response.json());
}

export function createWsConnectRequest(origin: string, fetch: typeof globalThis.fetch) {
  const baseUrl = normalizeWsConnectUrl(origin);
  if (baseUrl === null) throw new WsConnectRequestError({ status: "invalidResponse" });

  return function request<A>(
    path: string,
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    status: number,
    options: { readonly token?: string; readonly body?: string; readonly signal?: AbortSignal },
    decode: (response: Response) => A | Promise<A>,
  ): Promise<A> {
    const { token, body } = options;
    return Effect.runPromise(
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(`${baseUrl}${path}`, {
            method,
            headers: {
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body }),
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            signal,
          });
          if (response.status !== status) {
            const code = await readErrorCode(response);
            const retryAfter = response.status === 429 ? response.headers.get("retry-after") : null;
            const seconds =
              retryAfter !== null && /^\d+$/u.test(retryAfter) ? Number(retryAfter) : 0;
            throw new WsConnectRequestError({
              status: response.ok ? "invalidResponse" : response.status,
              ...(code === undefined ? {} : { code }),
              ...(seconds > 0 && Number.isSafeInteger(seconds)
                ? { retryAfterSeconds: seconds }
                : {}),
            });
          }
          try {
            return await decode(response);
          } catch {
            throw new WsConnectRequestError({ status: "invalidResponse" });
          }
        },
        catch: (error) =>
          isWsConnectRequestError(error)
            ? error
            : new WsConnectRequestError({ status: "unavailable" }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail(new WsConnectRequestError({ status: "unavailable" })),
        }),
      ),
      options.signal ? { signal: options.signal } : undefined,
    );
  };
}

export type WsConnectRequest = ReturnType<typeof createWsConnectRequest>;
