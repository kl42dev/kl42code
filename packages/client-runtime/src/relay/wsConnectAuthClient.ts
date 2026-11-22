import {
  WS_CONNECT_AUTH_PATHS,
  WsConnectAuthResponse,
  WsConnectChangePasswordRequest,
  WsConnectCreateUserRequest,
  WsConnectError,
  WsConnectErrorCode,
  WsConnectListUsersResponse,
  WsConnectLoginRequest,
  WsConnectResetPasswordRequest,
  WsConnectSessionResponse,
  WsConnectSetUserStatusRequest,
  WsConnectUserResponse,
  type WsConnectAccount,
} from "@t3tools/contracts/wsConnectAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class WsConnectRequestError extends Schema.TaggedError<WsConnectRequestError>()(
  "WsConnectRequestError",
  {
    status: Schema.Union([Schema.Number, Schema.Literals(["unavailable", "invalidResponse"])]),
    code: Schema.optionalKey(WsConnectErrorCode),
  },
) {}

export const isWsConnectRequestError = Schema.is(WsConnectRequestError);
const decodeError = Schema.decodeUnknownSync(Schema.fromJsonString(WsConnectError));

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

function requestBody<A>(schema: Schema.Decoder<A>, input: A): string {
  const parsed = Schema.decodeUnknownOption(schema)(input);
  if (Option.isNone(parsed)) throw new WsConnectRequestError({ status: 400 });
  return JSON.stringify(parsed.value);
}

function jsonResponse<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownSync(schema);
  return async (response: Response) => decode(await response.json());
}

export function createWsConnectAuthClient(origin: string, fetch: typeof globalThis.fetch) {
  const baseUrl = normalizeSecureRelayUrl(origin);
  if (baseUrl === null) throw new WsConnectRequestError({ status: "invalidResponse" });

  function request<A>(
    path: string,
    method: "GET" | "POST",
    status: number,
    options: { readonly token?: string; readonly body?: string },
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
            const code =
              path === WS_CONNECT_AUTH_PATHS.password && response.status === 401
                ? await readErrorCode(response)
                : undefined;
            throw new WsConnectRequestError({
              status: response.ok ? "invalidResponse" : response.status,
              ...(code === undefined ? {} : { code }),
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
    );
  }

  const paths = WS_CONNECT_AUTH_PATHS;
  return {
    login: (input: WsConnectLoginRequest) =>
      request(
        paths.login,
        "POST",
        200,
        { body: requestBody(WsConnectLoginRequest, input) },
        jsonResponse(WsConnectAuthResponse),
      ),
    session: (token: string) =>
      request(paths.session, "GET", 200, { token }, jsonResponse(WsConnectSessionResponse)),
    logout: (token: string) => request(paths.logout, "POST", 204, { token }, () => undefined),
    changePassword: (token: string, input: WsConnectChangePasswordRequest) =>
      request(
        paths.password,
        "POST",
        200,
        { token, body: requestBody(WsConnectChangePasswordRequest, input) },
        jsonResponse(WsConnectAuthResponse),
      ),
    listUsers: (token: string) =>
      request(paths.users, "GET", 200, { token }, jsonResponse(WsConnectListUsersResponse)),
    createUser: (token: string, input: WsConnectCreateUserRequest) =>
      request(
        paths.users,
        "POST",
        201,
        { token, body: requestBody(WsConnectCreateUserRequest, input) },
        jsonResponse(WsConnectUserResponse),
      ),
    setUserStatus: (
      token: string,
      userId: WsConnectAccount["userId"],
      input: WsConnectSetUserStatusRequest,
    ) =>
      request(
        paths.userStatus.replace(":userId", encodeURIComponent(userId)),
        "POST",
        200,
        { token, body: requestBody(WsConnectSetUserStatusRequest, input) },
        jsonResponse(WsConnectUserResponse),
      ),
    resetPassword: (
      token: string,
      userId: WsConnectAccount["userId"],
      input: WsConnectResetPasswordRequest,
    ) =>
      request(
        paths.userPassword.replace(":userId", encodeURIComponent(userId)),
        "POST",
        204,
        { token, body: requestBody(WsConnectResetPasswordRequest, input) },
        () => undefined,
      ),
  };
}
