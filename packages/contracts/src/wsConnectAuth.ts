import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const usersPath = "/v1/ws-connect/admin/users";
const invitationsPath = "/v1/ws-connect/admin/invitations";
const teamsPath = "/v1/ws-connect/teams";
const adminTeamsPath = "/v1/ws-connect/admin/teams";
const teamPath = `${teamsPath}/:teamId` as const;

export const WS_CONNECT_CAPABILITIES_PATH = "/v1/ws-connect/capabilities";
export const WsConnectCapabilities = Schema.Struct({
  teamsV1: Schema.optionalKey(Schema.Boolean),
  teamAccountsV1: Schema.optionalKey(Schema.Boolean),
  teamMemberAddOnlyV1: Schema.optionalKey(Schema.Boolean),
  accountAdminV2: Schema.optionalKey(Schema.Boolean),
  sessionManagementV1: Schema.optionalKey(Schema.Boolean),
  accountDisplayNameV1: Schema.optionalKey(Schema.Boolean),
  teamHostLinksV1: Schema.optionalKey(Schema.Boolean),
  personalHostsV1: Schema.optionalKey(Schema.Boolean),
  auditV1: Schema.optionalKey(Schema.Boolean),
  vaultV1: Schema.optionalKey(Schema.Literal(true)),
});
export type WsConnectCapabilities = typeof WsConnectCapabilities.Type;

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
  displayName: "/v1/ws-connect/auth/display-name",
  sessions: "/v1/ws-connect/auth/sessions",
  revokeSession: "/v1/ws-connect/auth/sessions/:sessionId",
  userSessions: `${usersPath}/:userId/sessions`,
  userSession: `${usersPath}/:userId/sessions/:sessionId`,
  logout: "/v1/ws-connect/auth/logout",
  logoutAll: "/v1/ws-connect/auth/logout-all",
  password: "/v1/ws-connect/auth/password",
  users: usersPath,
  user: `${usersPath}/:userId`,
  userDisplayName: `${usersPath}/:userId/display-name`,
  userPassword: `${usersPath}/:userId/password`,
  userStatus: `${usersPath}/:userId/status`,
  invitations: invitationsPath,
  invitation: `${invitationsPath}/:invitationId`,
  redeemInvitation: "/v1/ws-connect/auth/activation/redeem",
  completeActivation: "/v1/ws-connect/auth/activation/complete",
} as const;

export const WS_CONNECT_TEAM_PATHS = {
  teams: teamsPath,
  team: teamPath,
  members: `${teamPath}/members`,
  member: `${teamPath}/members/:userId`,
  accounts: `${teamPath}/accounts`,
  adminTeams: adminTeamsPath,
  adminTeam: `${adminTeamsPath}/:teamId`,
} as const;

export const WsConnectUsername = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_.-]{2,63}$/u),
);
export const WsConnectUserId = Schema.String.check(Schema.isUUID(4));
export const WS_CONNECT_DISPLAY_NAME_MAX_LENGTH = 128;
const displayNameControls = /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
const blankDisplayName =
  /^[\p{White_Space}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u{E0000}-\u{E007F}]*$/u;
const forbiddenDisplayNameFormat =
  /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u{E0000}-\u{E007F}]/u;

// Responses can carry previously stored names from a relay that predates write normalization.
export const WsConnectDisplayName = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.makeFilter((name) => !displayNameControls.test(name), {
    expected: "a single line without control characters",
  }),
  Schema.isMaxLength(WS_CONNECT_DISPLAY_NAME_MAX_LENGTH),
  Schema.makeFilter((name) => name === name.trim(), { expected: "a trimmed display name" }),
);

const writableDisplayName = WsConnectDisplayName.check(
  Schema.makeFilter(
    // Join controls and variation selectors are needed for script shaping and emoji presentation.
    (name) =>
      !forbiddenDisplayNameFormat.test(name.replace(/[\u200c\u200d\p{Variation_Selector}]/gu, "")),
    { expected: "a display name without invisible format or filler characters" },
  ),
);
const displayNameInput = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Union([Schema.Literal(""), writableDisplayName]),
    SchemaTransformation.transform({
      decode: (input: string) => {
        const name = input.normalize("NFC");
        if (displayNameControls.test(name)) return name;
        if (blankDisplayName.test(name)) return "";
        // Keep BOMs for validation. String.trim() would silently remove them from named input.
        return name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
      },
      encode: (name: string) => name,
    }),
  ),
);

export const WsConnectSetDisplayNameRequest = Schema.Struct({ displayName: displayNameInput });
export type WsConnectSetDisplayNameRequest = typeof WsConnectSetDisplayNameRequest.Type;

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

export const WsConnectDeviceLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\p{Cc}\p{Cs}]+$/u),
);

export const WsConnectAccessToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
const WsConnectInvitationCode = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
const WsConnectPasswordChangeTicket = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
export const WsConnectInvitationId = Schema.String.check(Schema.isUUID(4));
export const WsConnectInvitationPurpose = Schema.Literals(["activate", "reset"]);
export type WsConnectInvitationPurpose = typeof WsConnectInvitationPurpose.Type;
export const WsConnectLibraryDisposition = Schema.Literals(["kept", "transferred", "deleted"]);
export type WsConnectLibraryDisposition = typeof WsConnectLibraryDisposition.Type;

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

export const WsConnectAccountIdentity = Schema.Struct({
  userId: WsConnectUserId,
  username: WsConnectUsername,
  displayName: Schema.optionalKey(WsConnectDisplayName),
});
export type WsConnectAccountIdentity = typeof WsConnectAccountIdentity.Type;
export const WsConnectAccountIdentityResponse = Schema.Struct({
  account: WsConnectAccountIdentity,
});

export const WsConnectAccount = Schema.Struct({
  ...WsConnectAccountIdentity.fields,
  role: WsConnectRole,
});
export type WsConnectAccount = typeof WsConnectAccount.Type;

const utcTimestamp = Schema.String.check(
  Schema.makeFilter(
    (value) => {
      const date = DateTime.make(value);
      return Option.isSome(date) && DateTime.formatIso(date.value) === value;
    },
    { expected: "a UTC ISO timestamp" },
  ),
);

const sessionFields = {
  account: WsConnectAccount,
  expiresAt: utcTimestamp,
};

export const WsConnectSessionResponse = Schema.Struct(sessionFields);
export type WsConnectSessionResponse = typeof WsConnectSessionResponse.Type;

export const WsConnectSessionId = Schema.String.check(Schema.isUUID(4));
const WsConnectActiveSession = Schema.Struct({
  sessionId: WsConnectSessionId,
  current: Schema.Boolean,
  deviceLabel: Schema.optionalKey(WsConnectDeviceLabel),
  createdAt: Schema.optionalKey(utcTimestamp),
  expiresAt: utcTimestamp,
});
export type WsConnectActiveSession = typeof WsConnectActiveSession.Type;

export const WsConnectListSessionsResponse = Schema.Struct({
  sessions: Schema.Array(WsConnectActiveSession),
});
export type WsConnectListSessionsResponse = typeof WsConnectListSessionsResponse.Type;

export const WsConnectAuthResponse = Schema.Struct({
  ...sessionFields,
  accessToken: WsConnectAccessToken,
});
export type WsConnectAuthResponse = typeof WsConnectAuthResponse.Type;

export const WsConnectLoginRequest = Schema.Struct({
  username: WsConnectUsername,
  password: WsConnectPassword,
  deviceLabel: Schema.optionalKey(WsConnectDeviceLabel),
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
export const WsConnectSetUserRoleRequest = Schema.Struct({ role: WsConnectRole });
export type WsConnectSetUserRoleRequest = typeof WsConnectSetUserRoleRequest.Type;
export const WsConnectUpdateUserRequest = Schema.Struct({
  username: Schema.optionalKey(WsConnectUsername),
  role: Schema.optionalKey(WsConnectSetUserRoleRequest.fields.role),
}).check(
  Schema.makeFilter(({ username, role }) => username !== undefined || role !== undefined, {
    expected: "a username or installation role",
  }),
);
export type WsConnectUpdateUserRequest = typeof WsConnectUpdateUserRequest.Type;

export const WsConnectClosedAccount = Schema.Struct({
  ...WsConnectAccountIdentity.fields,
  closedAt: utcTimestamp,
  libraryDisposition: WsConnectLibraryDisposition,
});
export type WsConnectClosedAccount = typeof WsConnectClosedAccount.Type;
export const WsConnectClosedAccountResponse = Schema.Struct({ account: WsConnectClosedAccount });
export type WsConnectClosedAccountResponse = typeof WsConnectClosedAccountResponse.Type;

export const WsConnectIssueInvitationRequest = Schema.Union([
  Schema.Struct({ purpose: Schema.Literal("activate"), username: WsConnectUsername }),
  Schema.Struct({ purpose: WsConnectInvitationPurpose, userId: WsConnectUserId }),
]);
export type WsConnectIssueInvitationRequest = typeof WsConnectIssueInvitationRequest.Type;

const WsConnectInvitation = Schema.Struct({
  invitationId: WsConnectInvitationId,
  ...WsConnectAccountIdentity.fields,
  purpose: WsConnectInvitationPurpose,
  expiresAt: utcTimestamp,
  redeemedAt: Schema.NullOr(utcTimestamp),
  ticketExpiresAt: Schema.NullOr(utcTimestamp),
});
export type WsConnectInvitation = typeof WsConnectInvitation.Type;

export const WsConnectListInvitationsResponse = Schema.Struct({
  pendingUsers: Schema.Array(WsConnectAccountIdentity),
  invitations: Schema.Array(WsConnectInvitation),
});
export type WsConnectListInvitationsResponse = typeof WsConnectListInvitationsResponse.Type;

export const WsConnectIssueInvitationResponse = Schema.Struct({
  invitation: WsConnectInvitation,
  code: WsConnectInvitationCode,
});
export type WsConnectIssueInvitationResponse = typeof WsConnectIssueInvitationResponse.Type;

export const WsConnectRedeemInvitationResponse = Schema.Struct({
  purpose: WsConnectInvitationPurpose,
  ticket: WsConnectPasswordChangeTicket,
  expiresAt: utcTimestamp,
});
export type WsConnectRedeemInvitationResponse = typeof WsConnectRedeemInvitationResponse.Type;

export const WsConnectCompleteActivationRequest = Schema.Struct({
  newPassword: WsConnectNewPassword,
  deviceLabel: Schema.optionalKey(WsConnectDeviceLabel),
});

export const WsConnectTeamId = Schema.String.check(Schema.isUUID(4));
export const WsConnectTeamName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\p{Cc}\p{Cs}]+$/u),
);
export const WsConnectTeamRole = WsConnectRole;
export type WsConnectTeamRole = typeof WsConnectTeamRole.Type;

const WsConnectTeam = Schema.Struct({
  id: WsConnectTeamId,
  name: WsConnectTeamName,
  archivedAt: Schema.NullOr(utcTimestamp),
  legacyDefault: Schema.Boolean,
});
export type WsConnectTeam = typeof WsConnectTeam.Type;

const WsConnectMyTeam = Schema.Struct({ ...WsConnectTeam.fields, role: WsConnectTeamRole });
export type WsConnectMyTeam = typeof WsConnectMyTeam.Type;

const WsConnectTeamMember = Schema.Struct({
  ...WsConnectAccountIdentity.fields,
  enabled: Schema.Boolean,
  role: WsConnectTeamRole,
});
export type WsConnectTeamMember = typeof WsConnectTeamMember.Type;

const WsConnectTeamAccount = Schema.Struct({
  ...WsConnectAccountIdentity.fields,
  status: Schema.Literals(["enabled", "disabled", "closed"]),
});
export type WsConnectTeamAccount = typeof WsConnectTeamAccount.Type;

export const WsConnectListMyTeamsResponse = Schema.Struct({ teams: Schema.Array(WsConnectMyTeam) });
export type WsConnectListMyTeamsResponse = typeof WsConnectListMyTeamsResponse.Type;
export const WsConnectListAdminTeamsResponse = Schema.Struct({
  teams: Schema.Array(WsConnectTeam),
});
export type WsConnectListAdminTeamsResponse = typeof WsConnectListAdminTeamsResponse.Type;
export const WsConnectTeamResponse = Schema.Struct({ team: WsConnectTeam });
export type WsConnectTeamResponse = typeof WsConnectTeamResponse.Type;
export const WsConnectListTeamMembersResponse = Schema.Struct({
  members: Schema.Array(WsConnectTeamMember),
});
export type WsConnectListTeamMembersResponse = typeof WsConnectListTeamMembersResponse.Type;
export const WsConnectListTeamAccountsResponse = Schema.Struct({
  accounts: Schema.Array(WsConnectTeamAccount),
});
export type WsConnectListTeamAccountsResponse = typeof WsConnectListTeamAccountsResponse.Type;
export const WsConnectTeamMemberResponse = Schema.Struct({ member: WsConnectTeamMember });
export type WsConnectTeamMemberResponse = typeof WsConnectTeamMemberResponse.Type;

export const WsConnectCreateTeamRequest = Schema.Struct({
  name: WsConnectTeamName,
  initialAdminUserId: Schema.optionalKey(WsConnectUserId),
});
export type WsConnectCreateTeamRequest = typeof WsConnectCreateTeamRequest.Type;

export const WsConnectRenameTeamRequest = Schema.Struct({ name: WsConnectTeamName });
export const WsConnectSetTeamArchiveRequest = Schema.Struct({ archived: Schema.Boolean });

export const WsConnectPutTeamMemberRequest = Schema.Union([
  Schema.Struct({
    role: WsConnectTeamRole,
    recovery: Schema.optionalKey(Schema.Literal(false)),
    addOnly: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    role: Schema.Literal("admin"),
    recovery: Schema.Literal(true),
  }),
]);
export type WsConnectPutTeamMemberRequest = typeof WsConnectPutTeamMemberRequest.Type;

export const WsConnectErrorCode = Schema.Literals([
  "invalid_input",
  "request_too_large",
  "invalid_credentials",
  "invalid_session",
  "invalid_invitation",
  "invalid_activation_ticket",
  "invitation_not_applicable",
  "invitation_required",
  "admin_required",
  "user_not_found",
  "username_taken",
  "admin_account_required",
  "user_disabled",
  "team_not_found",
  "team_admin_required",
  "already_team_member",
  "last_installation_admin",
  "last_team_admin",
  "rate_limited",
  "internal_error",
]);

export const WsConnectError = Schema.Struct({ code: WsConnectErrorCode });
export type WsConnectError = typeof WsConnectError.Type;
