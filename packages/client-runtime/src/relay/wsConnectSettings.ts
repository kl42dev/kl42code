import type {
  WsConnectAccountIdentity,
  WsConnectAdminUser,
  WsConnectCapabilities,
  WsConnectListMyTeamsResponse,
} from "@t3tools/contracts/wsConnectAuth";

import type { createWsConnectAuthClient } from "./wsConnectAuthClient.ts";
import { isWsConnectRequestError, type WsConnectRequestError } from "./wsConnectHttp.ts";

const refusalCodes = {
  invalid_input: "invalidInput",
  request_too_large: "invalidInput",
  invalid_credentials: "invalidCredentials",
  invalid_session: "sessionExpired",
  invalid_invitation: "invalidInvitation",
  invalid_activation_ticket: "invalidInvitation",
  invitation_not_applicable: "invitationNotApplicable",
  invitation_required: "invitationRequired",
  admin_required: "accessDenied",
  user_not_found: "accountUnavailable",
  username_taken: "usernameTaken",
  admin_account_required: "resetRequiresMember",
  user_disabled: "accountDisabled",
  team_not_found: "teamUnavailable",
  team_admin_required: "teamAdminRequired",
  already_team_member: "alreadyTeamMember",
  last_installation_admin: "lastInstallationAdmin",
  last_team_admin: "lastTeamAdmin",
  rate_limited: "rateLimited",
  internal_error: "unavailable",
  closed_libraries_unavailable: "closedLibrariesUnavailable",
  closed_library_not_found: "closedLibraryUnavailable",
  closed_library_disposed: "closedLibraryDisposed",
  closed_library_preview_stale: "closedLibraryPreviewStale",
  closed_library_project_collision: "closedLibraryProjectCollision",
  closed_library_revision_collision: "closedLibraryRevisionCollision",
  closed_library_unpublished_selection: "closedLibraryUnpublishedSelection",
  registry_space_forbidden: "libraryAccessDenied",
  registry_not_found: "libraryItemUnavailable",
  registry_limit_exceeded: "libraryLimitReached",
} as const satisfies Record<NonNullable<WsConnectRequestError["code"]>, string>;

export interface WsConnectSettingsIssue {
  readonly code:
    | (typeof refusalCodes)[keyof typeof refusalCodes]
    | "invalidResponse"
    | "featureUnavailable";
  readonly retryAfterSeconds?: number;
}

export type WsConnectSettingsResult<A> =
  | { readonly status: "ok"; readonly value: A }
  | { readonly status: "error"; readonly issue: WsConnectSettingsIssue }
  | { readonly status: "stale" };

export function wsConnectSettingsIssue(error: unknown): WsConnectSettingsIssue {
  if (!isWsConnectRequestError(error)) return { code: "unavailable" };
  const code = error.code === undefined ? undefined : refusalCodes[error.code];
  if (code === "rateLimited" || error.status === 429) {
    return {
      code: "rateLimited",
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
    };
  }
  if (code !== undefined) return { code };
  switch (error.status) {
    case 400:
    case 413:
      return { code: "invalidInput" };
    case 401:
      return { code: "sessionExpired" };
    case 403:
      return { code: "accessDenied" };
    case 404:
      return { code: "featureUnavailable" };
    case "invalidResponse":
      return { code: error.status };
    default:
      return { code: "unavailable" };
  }
}

export const wsConnectSettingsFailed = (code: WsConnectSettingsIssue["code"]) =>
  ({ status: "error", issue: { code } }) as const;
export const wsConnectSettingsStale = { status: "stale" } as const;
export const wsConnectSettingsOk = <A>(value: A) => ({ status: "ok", value }) as const;

type AuthClient = ReturnType<typeof createWsConnectAuthClient>;
type Invoke = <A>(
  capability: keyof WsConnectCapabilities,
  admin: boolean,
  operation: (token: string) => Promise<A>,
  after?: (value: A) => void | Promise<void>,
) => Promise<WsConnectSettingsResult<A>>;

export function createWsConnectSettingsSession(
  key: number,
  client: AuthClient,
  teams: {
    readonly getSnapshot: () => {
      readonly value: WsConnectListMyTeamsResponse | null;
      readonly issue: WsConnectSettingsIssue | null;
    };
    readonly subscribe: (listener: () => void) => () => void;
    readonly load: (token: string, refresh?: boolean) => Promise<WsConnectListMyTeamsResponse>;
    readonly refreshAfterMutation: () => Promise<void>;
  },
  invoke: Invoke,
  onUser: (user: WsConnectAdminUser) => void | Promise<void>,
  onDisplayName: (account: WsConnectAccountIdentity) => void,
  onClose: (id: string) => void | Promise<void>,
  onSignOutEverywhere: () => Promise<void>,
) {
  const account = <A>(
    operation: (token: string) => Promise<A>,
    after?: (value: A) => void | Promise<void>,
  ) => invoke("accountAdminV2", false, operation, after);
  const admin = <A>(
    operation: (token: string) => Promise<A>,
    after?: (value: A) => void | Promise<void>,
  ) => invoke("accountAdminV2", true, operation, after);

  async function commitDisposition<Disposition, Preview>(
    write: () => Promise<WsConnectSettingsResult<Disposition>>,
    preview: () => Promise<WsConnectSettingsResult<Preview>>,
  ): Promise<
    WsConnectSettingsResult<
      | { readonly outcome: "done"; readonly result: Disposition }
      | { readonly outcome: "reviewAgain"; readonly preview: Preview }
    >
  > {
    const result = await write();
    if (result.status === "ok") {
      return wsConnectSettingsOk({ outcome: "done", result: result.value } as const);
    }
    if (result.status !== "error" || result.issue.code !== "closedLibraryPreviewStale") {
      return result;
    }
    const latest = await preview();
    return latest.status === "ok"
      ? wsConnectSettingsOk({ outcome: "reviewAgain", preview: latest.value } as const)
      : latest;
  }

  const previewLibraryTransfer = (userId: string, teamId: string) =>
    admin((token) => client.previewLibraryTransfer(token, userId, teamId));
  const previewLibraryDelete = (userId: string) =>
    admin((token) => client.previewLibraryDelete(token, userId));

  return {
    key,
    listUsers: () => admin(client.listUsers),
    setUserEnabled: (id: string, enabled: boolean) =>
      admin(
        (token) => client.setUserStatus(token, id, { enabled }),
        ({ user }) => onUser(user),
      ),
    updateUser: (id: string, input: Parameters<AuthClient["updateUser"]>[2]) =>
      admin(
        (token) => client.updateUser(token, id, input),
        ({ user }) => onUser(user),
      ),
    setOwnDisplayName: (displayName: string) =>
      invoke(
        "accountDisplayNameV1",
        false,
        (token) => client.setOwnDisplayName(token, displayName),
        ({ account }) => onDisplayName(account),
      ),
    setUserDisplayName: (id: string, displayName: string) =>
      invoke(
        "accountDisplayNameV1",
        true,
        (token) => client.setUserDisplayName(token, id, displayName),
        ({ account }) => onDisplayName(account),
      ),
    closeUser: (id: string) =>
      admin(
        (token) => client.closeUser(token, id),
        () => onClose(id),
      ),
    listInvitations: () => admin(client.listInvitations),
    issueInvitation: (input: Parameters<AuthClient["issueInvitation"]>[1]) =>
      admin((token) => client.issueInvitation(token, input)),
    revokeInvitation: (id: string) => admin((token) => client.revokeInvitation(token, id)),
    listSessions: () => account(client.listSessions),
    listUserSessions: (userId: string) =>
      invoke("sessionManagementV1", true, (token) => client.listUserSessions(token, userId)),
    revokeSession: (sessionId: string, userId?: string) =>
      invoke("sessionManagementV1", userId !== undefined, (token) =>
        client.revokeSession(token, sessionId, userId),
      ),
    signOutUser: (userId: string) =>
      invoke("sessionManagementV1", true, (token) => client.signOutUser(token, userId)),
    signOutEverywhere: () => account(client.signOutEverywhere, onSignOutEverywhere),
    getTeams: teams.getSnapshot,
    subscribeTeams: teams.subscribe,
    listMyTeams: (refresh = false) =>
      invoke("teamsV1", false, (token) => teams.load(token, refresh)),
    listAdminTeams: () => invoke("teamsV1", true, client.listAdminTeams),
    createTeam: (input: Parameters<AuthClient["createTeam"]>[1]) =>
      invoke(
        "teamsV1",
        true,
        (token) => client.createTeam(token, input),
        teams.refreshAfterMutation,
      ),
    renameTeam: (id: string, name: string) =>
      invoke(
        "teamsV1",
        false,
        (token) => client.renameTeam(token, id, name),
        teams.refreshAfterMutation,
      ),
    setTeamArchived: (id: string, archived: boolean) =>
      invoke(
        "teamsV1",
        true,
        (token) => client.setTeamArchived(token, id, archived),
        teams.refreshAfterMutation,
      ),
    listTeamMembers: (teamId: string) =>
      invoke("teamsV1", false, (token) => client.listTeamMembers(token, teamId)),
    listTeamAccounts: (teamId: string) =>
      invoke("teamAccountsV1", false, (token) => client.listTeamAccounts(token, teamId)),
    putTeamMember: (
      teamId: string,
      userId: string,
      input: Parameters<AuthClient["putTeamMember"]>[3],
    ) =>
      invoke(
        "addOnly" in input && input.addOnly ? "teamMemberAddOnlyV1" : "teamsV1",
        "recovery" in input && input.recovery === true,
        (token) => client.putTeamMember(token, teamId, userId, input),
        teams.refreshAfterMutation,
      ),
    removeTeamMember: (teamId: string, userId: string) =>
      invoke(
        "teamsV1",
        false,
        (token) => client.removeTeamMember(token, teamId, userId),
        teams.refreshAfterMutation,
      ),
    listClosedLibraries: (cursor?: string) =>
      admin((token) => client.listClosedLibraries(token, cursor)),
    listClosedLibraryPackages: (userId: string, cursor?: string) =>
      admin((token) => client.listClosedLibraryPackages(token, userId, cursor)),
    listClosedLibraryRevisions: (userId: string, packageId: string, cursor?: string) =>
      admin((token) => client.listClosedLibraryRevisions(token, userId, packageId, cursor)),
    readClosedLibraryRevision: (userId: string, packageId: string, revisionId: string) =>
      admin((token) => client.readClosedLibraryRevision(token, userId, packageId, revisionId)),
    listClosedLibraryProjects: (userId: string, cursor?: string) =>
      admin((token) => client.listClosedLibraryProjects(token, userId, cursor)),
    previewLibraryTransfer,
    previewLibraryDelete,
    transferLibrary: (userId: string, teamId: string, confirmation: string) =>
      commitDisposition(
        () => admin((token) => client.transferLibrary(token, userId, teamId, confirmation)),
        () => previewLibraryTransfer(userId, teamId),
      ),
    deleteLibrary: (userId: string, confirmation: string) =>
      commitDisposition(
        () => admin((token) => client.deleteLibrary(token, userId, confirmation)),
        () => previewLibraryDelete(userId),
      ),
    listAudit: (teamId: string | null, filters: Parameters<AuthClient["listAudit"]>[2]) =>
      invoke("auditV1", teamId === null, (token) => client.listAudit(token, teamId, filters)),
  };
}

export type WsConnectSettingsSession = ReturnType<typeof createWsConnectSettingsSession>;
