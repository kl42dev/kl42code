import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";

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
