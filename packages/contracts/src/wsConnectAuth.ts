import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const usersPath = "/v1/ws-connect/admin/users";

export const WS_CONNECT_CLIENT_CONFIG_PATH = "/api/client-config";
export const WsConnectClientConfig = Schema.Struct({
  wsConnectUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type WsConnectClientConfig = typeof WsConnectClientConfig.Type;

export const DesktopWsConnectUrlSettings = Schema.Struct({
  override: Schema.NullOr(Schema.String),
  runtimeDefault: Schema.NullOr(Schema.String),
});
export type DesktopWsConnectUrlSettings = typeof DesktopWsConnectUrlSettings.Type;

export const WS_CONNECT_AUTH_PATHS = {
  login: "/v1/ws-connect/auth/login",
  session: "/v1/ws-connect/auth/session",
  logout: "/v1/ws-connect/auth/logout",
  password: "/v1/ws-connect/auth/password",
  users: usersPath,
  userPassword: `${usersPath}/:userId/password`,
  userStatus: `${usersPath}/:userId/status`,
} as const;

export const WsConnectUsername = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_.-]{2,63}$/u),
);
export const WsConnectUserId = Schema.String.check(Schema.isUUID(4));
export const WsConnectRole = Schema.Literals(["admin", "member"]);
export type WsConnectRole = typeof WsConnectRole.Type;

export const WS_CONNECT_PASSWORD_MAX_BYTES = 256;

const validPassword = (value: string) => {
  if (value.length === 0 || value.length > WS_CONNECT_PASSWORD_MAX_BYTES) return false;
  let bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    if (point >= 0xd800 && point <= 0xdfff) return false;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes <= WS_CONNECT_PASSWORD_MAX_BYTES;
};

export const WsConnectPassword = Schema.String.check(
  Schema.makeFilter(validPassword, {
    expected: "a password of up to 256 UTF-8 bytes",
  }),
);
export const WsConnectNewPassword = WsConnectPassword.check(
  Schema.makeFilter((password) => Array.from(password).length >= 12, {
    expected: "a password with at least 12 Unicode characters",
  }),
);

export const WsConnectAccessToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));

const WsConnectSessionStorageIssue = Schema.Literals(["launchOnly", "clearFailed"]);

export const WsConnectSessionLoadResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    token: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ status: WsConnectSessionStorageIssue }),
]);
export type WsConnectSessionLoadResult = typeof WsConnectSessionLoadResult.Type;

export const WsConnectSessionSaveResult = Schema.Union([
  Schema.Literal("saved"),
  WsConnectSessionStorageIssue,
]);
export type WsConnectSessionSaveResult = typeof WsConnectSessionSaveResult.Type;

export const WsConnectSessionStorageUpdate = Schema.Struct({
  origin: Schema.String,
  operation: Schema.Literals(["save", "clear"]),
  // The store validates the bearer without including it in schema errors.
  token: Schema.String,
});
export type WsConnectSessionStorageUpdate = typeof WsConnectSessionStorageUpdate.Type;

export const WsConnectAccount = Schema.Struct({
  userId: WsConnectUserId,
  username: WsConnectUsername,
  role: WsConnectRole,
});
export type WsConnectAccount = typeof WsConnectAccount.Type;

const sessionFields = {
  account: WsConnectAccount,
  expiresAt: Schema.String.check(
    Schema.makeFilter(
      (value) => {
        const date = DateTime.make(value);
        return Option.isSome(date) && DateTime.formatIso(date.value) === value;
      },
      { expected: "a UTC ISO timestamp" },
    ),
  ),
};

export const WsConnectSessionResponse = Schema.Struct(sessionFields);
export type WsConnectSessionResponse = typeof WsConnectSessionResponse.Type;

export const WsConnectAuthResponse = Schema.Struct({
  ...sessionFields,
  accessToken: WsConnectAccessToken,
});
export type WsConnectAuthResponse = typeof WsConnectAuthResponse.Type;

export const WsConnectLoginRequest = Schema.Struct({
  username: WsConnectUsername,
  password: WsConnectPassword,
});
export type WsConnectLoginRequest = typeof WsConnectLoginRequest.Type;

export const WsConnectChangePasswordRequest = Schema.Struct({
  currentPassword: WsConnectPassword,
  newPassword: WsConnectNewPassword,
});
export type WsConnectChangePasswordRequest = typeof WsConnectChangePasswordRequest.Type;

export const WsConnectAdminUser = Schema.Struct({
  ...WsConnectAccount.fields,
  enabled: Schema.Boolean,
});
export type WsConnectAdminUser = typeof WsConnectAdminUser.Type;

export const WsConnectListUsersResponse = Schema.Struct({
  users: Schema.Array(WsConnectAdminUser),
});
export type WsConnectListUsersResponse = typeof WsConnectListUsersResponse.Type;

export const WsConnectCreateUserRequest = Schema.Struct({
  username: WsConnectUsername,
  password: WsConnectNewPassword,
});
export type WsConnectCreateUserRequest = typeof WsConnectCreateUserRequest.Type;

export const WsConnectUserResponse = Schema.Struct({ user: WsConnectAdminUser });
export type WsConnectUserResponse = typeof WsConnectUserResponse.Type;

export const WsConnectResetPasswordRequest = Schema.Struct({ newPassword: WsConnectNewPassword });
export type WsConnectResetPasswordRequest = typeof WsConnectResetPasswordRequest.Type;

export const WsConnectSetUserStatusRequest = Schema.Struct({ enabled: Schema.Boolean });
export type WsConnectSetUserStatusRequest = typeof WsConnectSetUserStatusRequest.Type;

export const WsConnectErrorCode = Schema.Literals([
  "invalid_input",
  "request_too_large",
  "invalid_credentials",
  "invalid_session",
  "admin_required",
  "user_not_found",
  "username_taken",
  "admin_account_required",
  "rate_limited",
  "internal_error",
]);

export const WsConnectError = Schema.Struct({ code: WsConnectErrorCode });
export type WsConnectError = typeof WsConnectError.Type;
