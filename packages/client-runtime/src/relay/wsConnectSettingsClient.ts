import {
  ConnectRegistryListPackagesResponse,
  ConnectRegistryListProjectsResponse,
  ConnectRegistryListRevisionsResponse,
  ConnectRegistryPullResponse,
  WS_CONNECT_CLOSED_LIBRARY_PATHS,
  WsConnectClosedLibraryConfirmRequest,
  WsConnectClosedLibraryDeletePreview,
  WsConnectClosedLibraryListResponse,
  WsConnectClosedLibraryResponse,
  WsConnectClosedLibraryTransferPreview,
} from "@t3tools/contracts/connectRegistry";
import {
  WS_CONNECT_AUDIT_PATHS,
  type WsConnectAuditAdminQuery,
  WsConnectAuditPage,
} from "@t3tools/contracts/wsConnectAudit";
import {
  WS_CONNECT_AUTH_PATHS,
  WS_CONNECT_TEAM_PATHS,
  WsConnectAccountIdentityResponse,
  WsConnectAuthResponse,
  WsConnectClosedAccountResponse,
  WsConnectCompleteActivationRequest,
  WsConnectCreateTeamRequest,
  WsConnectIssueInvitationRequest,
  WsConnectIssueInvitationResponse,
  WsConnectListAdminTeamsResponse,
  WsConnectListInvitationsResponse,
  WsConnectListSessionsResponse,
  WsConnectListTeamAccountsResponse,
  WsConnectPutTeamMemberRequest,
  WsConnectRedeemInvitationResponse,
  WsConnectRenameTeamRequest,
  WsConnectSetDisplayNameRequest,
  WsConnectSetTeamArchiveRequest,
  WsConnectTeamMemberResponse,
  WsConnectTeamResponse,
  WsConnectUpdateUserRequest,
  WsConnectUserResponse,
  WsConnectAccessToken,
} from "@t3tools/contracts/wsConnectAuth";
import * as Schema from "effect/Schema";

import {
  jsonResponse,
  requestBody,
  type WsConnectRequest,
  WsConnectRequestError,
} from "./wsConnectHttp.ts";
import { createWsConnectRelayReads } from "./wsConnectRelayReads.ts";

const auth = WS_CONNECT_AUTH_PATHS;
const teams = WS_CONNECT_TEAM_PATHS;
const closed = WS_CONNECT_CLOSED_LIBRARY_PATHS;
const isCredential = Schema.is(WsConnectAccessToken);

function credential(value: string) {
  if (!isCredential(value)) throw new WsConnectRequestError({ status: 401 });
  return value;
}

function route(path: string, params: Readonly<Record<string, string>>) {
  return path.replace(/:(\w+)/gu, (match, name: string) =>
    Object.hasOwn(params, name) ? encodeURIComponent(params[name]!) : match,
  );
}

function query(path: string, fields: Readonly<Record<string, string | number | undefined>>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const suffix = params.toString();
  return suffix ? `${path}?${suffix}` : path;
}

const cursorQuery = (path: string, cursor?: string) => query(path, { cursor });

export function createWsConnectSettingsClient(request: WsConnectRequest) {
  const get = <A>(path: string, token: string, schema: Schema.Decoder<A>) =>
    request(path, "GET", 200, { token }, jsonResponse(schema));

  const remove = (path: string, token: string) =>
    request(path, "DELETE", 204, { token }, () => undefined);

  const write = <Input, Output>(
    path: string,
    method: "POST" | "PATCH" | "PUT" | "DELETE",
    status: 200 | 201,
    token: string,
    input: Input,
    schema: Schema.Decoder<Input>,
    output: Schema.Decoder<Output>,
    signal?: AbortSignal,
  ) =>
    request(
      path,
      method,
      status,
      { token, body: requestBody(schema, input), ...(signal && { signal }) },
      jsonResponse(output),
    );

  const reads = createWsConnectRelayReads(request);
  return {
    discover: reads.discover,
    redeemInvitation: (code: string, signal?: AbortSignal) =>
      request(
        auth.redeemInvitation,
        "POST",
        200,
        { token: credential(code), ...(signal && { signal }) },
        jsonResponse(WsConnectRedeemInvitationResponse),
      ),
    completeActivation: (
      ticket: string,
      input: typeof WsConnectCompleteActivationRequest.Type,
      signal?: AbortSignal,
    ) =>
      write(
        auth.completeActivation,
        "POST",
        200,
        credential(ticket),
        input,
        WsConnectCompleteActivationRequest,
        WsConnectAuthResponse,
        signal,
      ),
    listInvitations: (token: string) =>
      get(auth.invitations, token, WsConnectListInvitationsResponse),
    issueInvitation: (token: string, input: WsConnectIssueInvitationRequest) =>
      write(
        auth.invitations,
        "POST",
        201,
        token,
        input,
        WsConnectIssueInvitationRequest,
        WsConnectIssueInvitationResponse,
      ),
    revokeInvitation: (token: string, invitationId: string) =>
      remove(route(auth.invitation, { invitationId }), token),
    updateUser: (token: string, userId: string, input: WsConnectUpdateUserRequest) =>
      write(
        route(auth.user, { userId }),
        "PATCH",
        200,
        token,
        input,
        WsConnectUpdateUserRequest,
        WsConnectUserResponse,
      ),
    setOwnDisplayName: (token: string, displayName: string) =>
      write(
        auth.displayName,
        "PATCH",
        200,
        token,
        { displayName },
        WsConnectSetDisplayNameRequest,
        WsConnectAccountIdentityResponse,
      ),
    setUserDisplayName: (token: string, userId: string, displayName: string) =>
      write(
        route(auth.userDisplayName, { userId }),
        "PATCH",
        200,
        token,
        { displayName },
        WsConnectSetDisplayNameRequest,
        WsConnectAccountIdentityResponse,
      ),
    closeUser: (token: string, userId: string) =>
      request(
        route(auth.user, { userId }),
        "DELETE",
        200,
        { token },
        jsonResponse(WsConnectClosedAccountResponse),
      ),
    listSessions: (token: string) => get(auth.sessions, token, WsConnectListSessionsResponse),
    listUserSessions: (token: string, userId: string) =>
      get(route(auth.userSessions, { userId }), token, WsConnectListSessionsResponse),
    revokeSession: (token: string, sessionId: string, userId?: string) =>
      remove(
        userId === undefined
          ? route(auth.revokeSession, { sessionId })
          : route(auth.userSession, { userId, sessionId }),
        token,
      ),
    signOutUser: (token: string, userId: string) =>
      remove(route(auth.userSessions, { userId }), token),
    signOutEverywhere: (token: string) =>
      request(auth.logoutAll, "POST", 204, { token }, () => undefined),
    listMyTeams: (token: string, signal?: AbortSignal) =>
      reads.listMyTeams(credential(token), signal),
    listAdminTeams: (token: string) =>
      get(teams.adminTeams, token, WsConnectListAdminTeamsResponse),
    createTeam: (token: string, input: WsConnectCreateTeamRequest) =>
      write(
        teams.adminTeams,
        "POST",
        201,
        token,
        input,
        WsConnectCreateTeamRequest,
        WsConnectTeamResponse,
      ),
    renameTeam: (token: string, teamId: string, name: string) =>
      write(
        route(teams.team, { teamId }),
        "PATCH",
        200,
        token,
        { name },
        WsConnectRenameTeamRequest,
        WsConnectTeamResponse,
      ),
    setTeamArchived: (token: string, teamId: string, archived: boolean) =>
      write(
        route(teams.adminTeam, { teamId }),
        "PATCH",
        200,
        token,
        { archived },
        WsConnectSetTeamArchiveRequest,
        WsConnectTeamResponse,
      ),
    listTeamMembers: (token: string, teamId: string) =>
      reads.listTeamMembers(credential(token), teamId),
    listTeamAccounts: (token: string, teamId: string) =>
      get(route(teams.accounts, { teamId }), token, WsConnectListTeamAccountsResponse),
    putTeamMember: (
      token: string,
      teamId: string,
      userId: string,
      input: WsConnectPutTeamMemberRequest,
    ) =>
      write(
        route(teams.member, { teamId, userId }),
        "PUT",
        200,
        token,
        input,
        WsConnectPutTeamMemberRequest,
        WsConnectTeamMemberResponse,
      ),
    removeTeamMember: (token: string, teamId: string, userId: string) =>
      remove(route(teams.member, { teamId, userId }), token),
    listClosedLibraries: (token: string, cursor?: string) =>
      get(cursorQuery(closed.libraries, cursor), token, WsConnectClosedLibraryListResponse),
    listClosedLibraryPackages: (token: string, userId: string, cursor?: string) =>
      get(
        cursorQuery(route(closed.packages, { userId }), cursor),
        token,
        ConnectRegistryListPackagesResponse,
      ),
    listClosedLibraryRevisions: (
      token: string,
      userId: string,
      packageId: string,
      cursor?: string,
    ) =>
      get(
        cursorQuery(route(closed.revisions, { userId, packageId }), cursor),
        token,
        ConnectRegistryListRevisionsResponse,
      ),
    readClosedLibraryRevision: (
      token: string,
      userId: string,
      packageId: string,
      revisionId: string,
    ) =>
      get(
        route(closed.revision, { userId, packageId, revisionId }),
        token,
        ConnectRegistryPullResponse,
      ),
    listClosedLibraryProjects: (token: string, userId: string, cursor?: string) =>
      get(
        cursorQuery(route(closed.projects, { userId }), cursor),
        token,
        ConnectRegistryListProjectsResponse,
      ),
    previewLibraryTransfer: (token: string, userId: string, teamId: string) =>
      get(
        route(closed.transferPreview, { userId, teamId }),
        token,
        WsConnectClosedLibraryTransferPreview,
      ),
    transferLibrary: (token: string, userId: string, teamId: string, confirmation: string) =>
      write(
        route(closed.transfer, { userId, teamId }),
        "POST",
        200,
        token,
        { confirmation },
        WsConnectClosedLibraryConfirmRequest,
        WsConnectClosedLibraryResponse,
      ),
    previewLibraryDelete: (token: string, userId: string) =>
      get(route(closed.deletePreview, { userId }), token, WsConnectClosedLibraryDeletePreview),
    deleteLibrary: (token: string, userId: string, confirmation: string) =>
      write(
        route(closed.library, { userId }),
        "DELETE",
        200,
        token,
        { confirmation },
        WsConnectClosedLibraryConfirmRequest,
        WsConnectClosedLibraryResponse,
      ),
    listAudit: (token: string, teamId: string | null, filters: WsConnectAuditAdminQuery) => {
      const path =
        teamId === null
          ? WS_CONNECT_AUDIT_PATHS.installation
          : route(WS_CONNECT_AUDIT_PATHS.team, { teamId });
      const { teamId: filterTeamId, ...otherFilters } = filters;
      return get(
        query(path, teamId === null ? { ...otherFilters, teamId: filterTeamId } : otherFilters),
        token,
        WsConnectAuditPage,
      );
    },
  };
}
