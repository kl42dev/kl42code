import type { AuthClientPresentationMetadata } from "@t3tools/contracts";
import type {
  WsConnectAuditAction,
  WsConnectAuditEntry,
  WsConnectAuditTargetType,
  WsConnectPersonalHostAuditAction,
  WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET,
} from "@t3tools/contracts/wsConnectAudit";
import type { WsConnectLibraryDisposition } from "@t3tools/contracts/wsConnectAuth";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { WsConnectSettingsIssue } from "./wsConnectSettings.ts";

const issueMessages = {
  alreadyTeamMember: msg(
    "This person is already on the team. Use the roster to change their role.",
  ),
  invalidInput: msg("Check the information you entered and try again."),
  invalidCredentials: msg("Check your username and password."),
  sessionExpired: msg("Your Connect session ended. Sign in again."),
  invalidInvitation: msg(
    "This code could not be used. Check it or ask your administrator for a new one.",
  ),
  invitationNotApplicable: msg(
    "This account can no longer use that kind of invitation. Refresh the account list.",
  ),
  invitationRequired: msg("Use an invitation to add a member or help them reset their password."),
  accessDenied: msg("An installation administrator is required."),
  accountUnavailable: msg("This account is no longer available."),
  usernameTaken: msg("This username is already in use or reserved."),
  resetRequiresMember: msg("Reset invitations are available only for members."),
  accountDisabled: msg("Enable this account before taking this action."),
  teamUnavailable: msg("This team is no longer available to you."),
  teamAdminRequired: msg("You need to be an administrator of this team."),
  lastInstallationAdmin: msg("At least one enabled installation administrator must remain."),
  lastTeamAdmin: msg(
    "Every active team needs an enabled administrator. Appoint another team administrator first.",
  ),
  rateLimited: msg("Too many attempts. Wait before trying again."),
  unavailable: msg("Could not complete the request. Try again."),
  closedLibrariesUnavailable: msg("Closed Libraries are unavailable on this relay."),
  closedLibraryUnavailable: msg("This closed Library is no longer available."),
  closedLibraryDisposed: msg(
    "This Library has already been transferred or deleted. Refresh the list.",
  ),
  closedLibraryPreviewStale: msg(
    "The Library changed. Review the updated preview before confirming.",
  ),
  closedLibraryProjectCollision: msg("The destination already has a conflicting project."),
  closedLibraryRevisionCollision: msg(
    "The destination already has a conflicting package revision.",
  ),
  closedLibraryUnpublishedSelection: msg(
    "A project uses a revision that would be missing from the destination.",
  ),
  libraryAccessDenied: msg("You no longer have access to this Library or destination team."),
  libraryItemUnavailable: msg("This item is no longer available."),
  libraryLimitReached: msg("This would exceed a Library limit."),
  invalidResponse: msg("The Connect relay returned an unexpected response."),
  featureUnavailable: msg("This feature is unavailable on this relay."),
} satisfies Record<WsConnectSettingsIssue["code"], string>;

export function wsConnectIssueText(issue: WsConnectSettingsIssue, m: MFunctionType = mFallback) {
  if (issue.code === "rateLimited" && issue.retryAfterSeconds !== undefined) {
    return m(msg("Too many attempts. Wait {seconds} seconds before trying again."), {
      seconds: issue.retryAfterSeconds,
    });
  }
  return m(issueMessages[issue.code]);
}

export function wsConnectDeviceLabel(
  { browser, os, deviceModel, surface }: AuthClientPresentationMetadata,
  app: string,
  deviceName?: string | null,
) {
  const name = browser && browser !== "other" && browser !== "unknown" ? browser : app;
  const platform = surface !== "mobile" && os !== "other" && os !== "unknown" ? os : null;
  const separator = " · ";
  const clean = (text: string, limit: number) =>
    text
      .slice(0, Math.max(0, limit))
      .replace(/[\p{Cc}\p{Cs}]/gu, "")
      .trim();
  const details = clean([name, platform, deviceModel].filter(Boolean).join(separator), 128);
  const prefix = clean(deviceName ?? "", 128 - details.length - separator.length);
  if (!prefix || prefix === deviceModel) return details;
  if (surface === "mobile" && (prefix === "iPhone" || prefix === "iPad")) return details;
  return prefix + separator + details;
}

export function formatWsConnectAccountLabel({
  username,
  displayName,
}: {
  readonly username: string;
  readonly displayName?: string | undefined;
}) {
  return displayName ? `${displayName} (${username})` : username;
}

const libraryDispositions = {
  kept: msg("Kept"),
  transferred: msg("Transferred"),
  deleted: msg("Deleted"),
} satisfies Record<WsConnectLibraryDisposition, string>;

export function wsConnectLibraryDispositionText(
  value: WsConnectLibraryDisposition,
  m: MFunctionType,
) {
  return m(libraryDispositions[value]);
}

const auditActions = {
  "account.bootstrap": msg("Set up the first administrator"),
  "account.create": msg("Reserved a username"),
  "account.activate": msg("Activated an account"),
  "account.rename": msg("Renamed an account"),
  "account.close": msg("Closed an account"),
  "account.role": msg("Changed an installation role"),
  "account.status": msg("Changed account access"),
  "account.password_change": msg("Changed a password"),
  "account.password_reset": msg("Reset a password"),
  "account.logout": msg("Signed out one session"),
  "account.logout_all": msg("Signed out on all devices"),
  "account.recover": msg("Recovered an administrator account"),
  "invitation.issue": msg("Issued an invitation"),
  "invitation.redeem": msg("Used an invitation"),
  "invitation.revoke": msg("Revoked an invitation"),
  "team.create": msg("Created a team"),
  "team.rename": msg("Renamed a team"),
  "team.archive": msg("Archived a team"),
  "team.restore": msg("Restored a team"),
  "membership.set": msg("Added a team member or changed their role"),
  "membership.remove": msg("Removed a team member"),
  "membership.recover": msg("Appointed a team administrator"),
  "host.start": msg("Started sharing a server"),
  "host.complete": msg("Shared a server"),
  "host.disable": msg("Stopped sharing a server"),
  "host.link_start": msg("Requested to share a server with a team"),
  "host.link_approve": msg("Approved sharing a server with a team"),
  "host.link_detach": msg("Removed a team's server access"),
  "host.grant_set": msg("Changed someone’s server access"),
  "personal_host.enrolled": msg("Added an environment to the account"),
  "personal_host.disabled": msg("Removed an environment from the account"),
  "library.inspect": msg("Looked inside a closed Library"),
  "library.pull": msg("Opened a closed Library revision"),
  "library.transfer": msg("Transferred a closed Library"),
  "library.delete": msg("Deleted a closed Library"),
  "library.revision_remove": msg("Removed a Library revision"),
  "library.project_create": msg("Added a Library project"),
  "library.project_update": msg("Updated a Library project"),
  "library.project_remove": msg("Removed a Library project"),
  "library.placement_set": msg("Linked a project copy"),
  "library.placement_remove": msg("Unlinked a project copy"),
} satisfies Record<WsConnectAuditAction | WsConnectPersonalHostAuditAction, string>;

const auditTargets = {
  account: msg("Account"),
  invitation: msg("Invitation"),
  team: msg("Team"),
  membership: msg("Team member"),
  host_enrollment: msg("Shared server"),
  host_link: msg("Server shared with a team"),
  host_grant: msg("Server access"),
  personal_host_enrollment: msg("Account environment"),
  closed_library: msg("Closed Library"),
  library_revision: msg("Library revision"),
  library_project: msg("Library project"),
  library_placement: msg("Linked project copy"),
} satisfies Record<WsConnectAuditTargetType | typeof WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET, string>;

export function wsConnectAuditActionText(action: string, m: MFunctionType, teamView = false) {
  if (teamView && action === "library.transfer")
    return m(msg("Transferred a closed Library into this team"));
  return Object.hasOwn(auditActions, action)
    ? m(auditActions[action as keyof typeof auditActions])
    : action;
}

export function wsConnectAuditTargetText(target: string, m: MFunctionType) {
  return Object.hasOwn(auditTargets, target)
    ? m(auditTargets[target as keyof typeof auditTargets])
    : target;
}

export function wsConnectAuditActorName(
  event: Pick<WsConnectAuditEntry, "actorName" | "actorDisplayName">,
) {
  return formatWsConnectAccountLabel({
    username: event.actorName,
    displayName: event.actorDisplayName,
  });
}

export function wsConnectAuditTargetName(event: WsConnectAuditEntry) {
  const { before, after } = event.details;
  if (event.targetDisplayName) {
    const username = after?.username ?? before?.username;
    if (username)
      return formatWsConnectAccountLabel({ username, displayName: event.targetDisplayName });
  }
  return after?.username ?? after?.name ?? before?.username ?? before?.name ?? event.targetId;
}
