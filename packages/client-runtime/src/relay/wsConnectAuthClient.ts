import {
  WS_CONNECT_AUTH_PATHS,
  WsConnectAuthResponse,
  WsConnectChangePasswordRequest,
  WsConnectCreateUserRequest,
  WsConnectListUsersResponse,
  WsConnectLoginRequest,
  WsConnectResetPasswordRequest,
  WsConnectSessionResponse,
  WsConnectSetUserStatusRequest,
  WsConnectUserResponse,
  type WsConnectAccount,
} from "@t3tools/contracts/wsConnectAuth";
import { createWsConnectRequest, jsonResponse, requestBody } from "./wsConnectHttp.ts";
import { createWsConnectSettingsClient } from "./wsConnectSettingsClient.ts";

export function createWsConnectAuthClient(origin: string, fetch: typeof globalThis.fetch) {
  const request = createWsConnectRequest(origin, fetch);
  const paths = WS_CONNECT_AUTH_PATHS;
  return {
    ...createWsConnectSettingsClient(request),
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
