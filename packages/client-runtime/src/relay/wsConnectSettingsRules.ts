import type {
  WsConnectAdminUser,
  WsConnectTeamAccount,
  WsConnectTeamMember,
} from "@t3tools/contracts/wsConnectAuth";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { WsConnectSettingsIssue, WsConnectSettingsResult } from "./wsConnectSettings.ts";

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

export function prependWsConnectTeamMember(
  members: readonly WsConnectTeamMember[],
  added: WsConnectTeamMember,
) {
  return [added, ...members.filter(({ userId }) => userId !== added.userId)];
}

export function filterWsConnectTeamAccounts(
  accounts: readonly WsConnectTeamAccount[],
  roster: readonly Pick<WsConnectTeamMember, "userId">[],
  query: string,
) {
  const needle = query.trim().toLowerCase();
  const members = new Set(roster.map(({ userId }) => userId));
  return accounts
    .filter(
      ({ username, displayName }) =>
        username.toLowerCase().includes(needle) || displayName?.toLowerCase().includes(needle),
    )
    .map((account) => ({
      account,
      reason: members.has(account.userId)
        ? ("alreadyTeamMember" as const)
        : account.status === "enabled"
          ? null
          : account.status,
    }));
}

export function isWsConnectTeamAccessLost(result: WsConnectSettingsResult<unknown>) {
  return (
    result.status === "error" &&
    (result.issue.code === "teamUnavailable" || result.issue.code === "teamAdminRequired")
  );
}

export function wsConnectCursorReset(issue: WsConnectSettingsIssue, loadingMore: boolean) {
  switch (issue.code) {
    case "sessionExpired":
    case "accessDenied":
    case "teamAdminRequired":
    case "teamUnavailable":
    case "libraryAccessDenied":
    case "closedLibraryUnavailable":
    case "closedLibraryDisposed":
      return "page";
    case "invalidInput":
      return loadingMore ? "cursor" : null;
    default:
      return null;
  }
}

export function wsConnectWaitSeconds(issue: WsConnectSettingsIssue | null) {
  return issue?.code === "rateLimited" ? issue.retryAfterSeconds : undefined;
}

export function scheduleWsConnectWait(seconds: number | undefined, onElapsed: () => void) {
  if (seconds === undefined) return;
  const timer = Effect.runFork(
    Effect.sleep(Duration.seconds(seconds)).pipe(Effect.andThen(Effect.sync(onElapsed))),
  );
  return () => timer.interruptUnsafe();
}
