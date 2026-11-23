import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";

import type { WsConnectSettingsResult } from "./wsConnectSettings.ts";

type RoleAndStatus = Pick<WsConnectAdminUser, "role" | "enabled">;

export function isWsConnectEligibleAdmin({ role, enabled }: RoleAndStatus) {
  return role === "admin" && enabled;
}

export function isWsConnectLastEligibleAdmin(account: RoleAndStatus, eligibleAdminCount: number) {
  return eligibleAdminCount === 1 && isWsConnectEligibleAdmin(account);
}

export function isWsConnectAdminPromotionBlocked({ role, enabled }: RoleAndStatus) {
  return role === "member" && !enabled;
}

export function isWsConnectTeamAccessLost(result: WsConnectSettingsResult<unknown>) {
  return (
    result.status === "error" &&
    (result.issue.code === "teamUnavailable" || result.issue.code === "teamAdminRequired")
  );
}
