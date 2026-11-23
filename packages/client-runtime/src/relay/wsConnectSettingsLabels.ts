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
  sessionExpired: msg("Your WS Connect session ended. Sign in again."),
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
  invalidResponse: msg("WS Connect returned an unexpected response."),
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
