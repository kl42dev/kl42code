import {
  WS_CONNECT_CAPABILITIES_PATH,
  WS_CONNECT_TEAM_PATHS,
  WsConnectCapabilities,
  WsConnectListMyTeamsResponse,
  WsConnectListTeamMembersResponse,
} from "@t3tools/contracts/wsConnectAuth";

import { isWsConnectRequestError, jsonResponse, type WsConnectRequest } from "./wsConnectHttp.ts";

export function createWsConnectRelayReads(request: WsConnectRequest) {
  return {
    async discover() {
      try {
        return await request(
          WS_CONNECT_CAPABILITIES_PATH,
          "GET",
          200,
          {},
          jsonResponse(WsConnectCapabilities),
        );
      } catch (error) {
        if (
          isWsConnectRequestError(error) &&
          (error.status === 404 || error.status === 405 || error.status === 501)
        )
          return {};
        throw error;
      }
    },
    listMyTeams: (token: string, signal?: AbortSignal) =>
      request(
        WS_CONNECT_TEAM_PATHS.teams,
        "GET",
        200,
        { token, ...(signal && { signal }) },
        jsonResponse(WsConnectListMyTeamsResponse),
      ),
    listTeamMembers: (token: string, teamId: string) =>
      request(
        WS_CONNECT_TEAM_PATHS.members.replace(":teamId", encodeURIComponent(teamId)),
        "GET",
        200,
        { token },
        jsonResponse(WsConnectListTeamMembersResponse),
      ),
  };
}
