import type * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { ConnectionTarget, SupervisorConnectionState } from "../connection/model.ts";
import { isTeamAccessRefusal } from "../connection/teamHostAuthorization.ts";
import type { PersonalHostErrorReason } from "./personalHostClient.ts";
import { personalHostEligibilityText, personalHostErrorText } from "./personalHostLabels.ts";
import { commandFailure } from "./personalHostSettings.ts";
import type {
  EnvironmentShare,
  EnvironmentSharing,
  SharedEnvironment,
  SharingFailure,
  SharingStep,
} from "./teamHostSharing.ts";

const teamName = ({ teamName }: Pick<EnvironmentShare, "teamName">, m: MFunctionType) =>
  teamName ?? m(msg("another team"));

/** For the owner: who has access now. Null while nobody has. */
export function sharedWithText(shares: ReadonlyArray<EnvironmentShare>, m: MFunctionType) {
  const active = shares.filter(({ state }) => state === "active");
  return active.length === 0
    ? null
    : m(
        // With a $context, the values have to go to msg(): it returns plain English without them.
        msg("Shared with {teams}", {
          $context: "names the teams an environment is shared with",
          teams: active.map((share) => teamName(share, m)).join(", "),
        }),
      );
}

const shareLines = {
  active: msg("Shared with {team}"),
  paused: msg("Sharing with {team} is paused until you confirm it."),
  ended: msg("Sharing with {team} is not active. Share again to give its members access."),
  elsewhere: msg("Shared through a different Connect relay."),
} satisfies Record<EnvironmentShare["state"], string>;

export function shareLineText(share: EnvironmentShare, m: MFunctionType) {
  return m(shareLines[share.state], { team: teamName(share, m) });
}

/**
 * For a member: whether the host refuses access until its owner confirms the share. A device that
 * waits for approval has the same failure cause, but fails for now only and says so itself.
 */
export const sharingWaitsForOwner = (
  target: ConnectionTarget,
  { phase, lastFailure }: Pick<SupervisorConnectionState, "phase" | "lastFailure">,
) =>
  target._tag === "TeamHostConnectionTarget" &&
  (phase === "blocked" || phase === "connecting") &&
  lastFailure?._tag === "ConnectionBlockedError" &&
  lastFailure.failureCause === "approval_pending";

/** For a member: whether the last answer, from Connect or the host, was that access is over. */
export const sharingEnded = (
  target: ConnectionTarget,
  { lastFailure }: Pick<SupervisorConnectionState, "lastFailure">,
) =>
  target._tag === "TeamHostConnectionTarget" &&
  lastFailure !== null &&
  isTeamAccessRefusal(lastFailure) &&
  lastFailure.failureCause !== "approval_pending";

export const sharingWaitText = (m: MFunctionType) =>
  m(msg("Waiting for the owner to confirm sharing."));

/** What the owner agrees to. Every way to give a team access shows it. */
export function sharingNotice(
  { label, shares, first }: EnvironmentSharing,
  share: EnvironmentShare | null,
  teamId: string | null,
  m: MFunctionType,
): ReadonlyArray<string> {
  // Sharing starts over once the first share can not be used, and that one carries all others.
  const replaced =
    first && share?.state !== "active" && share?.state !== "paused"
      ? shares.filter((other) => other.teamId !== teamId)
      : [];
  return [
    ...(replaced.length === 0
      ? []
      : [
          m(
            msg(
              "This also ends the old sharing with {teams}. To keep it, share with them again afterwards.",
            ),
            { teams: replaced.map((other) => teamName(other, m)).join(", ") },
          ),
        ]),
    m(msg("Members can run commands on {label} as your user account."), { label }),
    m(msg("Everyone in every team it is shared with sees the same threads.")),
    m(
      msg(
        "Somebody with a terminal can create access of their own, such as a new sign-in. Stopping sharing does not undo that.",
      ),
    ),
  ];
}

export function sharingMembersNote(m: MFunctionType) {
  return m(
    msg(
      "A member you remove loses access through this team within five minutes. Another team may still give them access.",
    ),
  );
}

/** Why the members of a team can not be listed. */
export function sharingMembersErrorText(cause: Cause.Cause<unknown>, m: MFunctionType) {
  return personalHostErrorText(commandFailure({ cause }), m);
}

/** Why this person can not share it with a team from here, and who can help. */
export function sharingBlockerText(
  { status, shares, teams, teamAdmin, first, installationAdmin }: EnvironmentSharing,
  share: EnvironmentShare | null,
  m: MFunctionType,
): string | null {
  switch (status) {
    case "ready":
      break;
    case "update-required":
      return m(
        msg("Update T3 Code on this environment to share it. Teams that have access now keep it."),
      );
    case "insecure":
      return m(msg("Connect to this environment over HTTPS to share it."));
    case "check-failed":
      return m(msg("Could not check whether this environment is shared."));
    default:
      return personalHostEligibilityText(status, m);
  }
  if (share?.state === "active" || share?.state === "paused") return null;
  if (share?.state === "elsewhere") return m(shareLines.elsewhere);
  if (share === null && shares.some(({ state }) => state === "elsewhere")) {
    return m(msg("It is shared through a different Connect relay. Stop that sharing first."));
  }
  if (share === null && teams.length === 0) {
    return m(
      teamAdmin
        ? msg(
            "Already shared with every team you administer. To change who has access, use the button next to the team.",
          )
        : msg(
            "Only a team administrator can share with a team. Ask a team administrator to make you one.",
          ),
    );
  }
  if (first && !installationAdmin) {
    return m(msg("Ask an installation administrator to share this machine first."));
  }
  return null;
}

/** What stopping does. The team it was first shared with carries the others. */
export function stopSharingText(
  share: EnvironmentShare,
  { label, shares }: EnvironmentSharing,
  m: MFunctionType,
): string {
  const first = share.approvalId === null;
  const others = first ? shares.filter((other) => other !== share) : [];
  const remains = !first && shares.some((other) => other !== share && other.state === "active");
  return [
    remains
      ? m(msg("Sessions through {team} end now. Other teams keep access."), {
          team: teamName(share, m),
        })
      : m(msg("Members of {team} lose access to {label} and are signed out now."), {
          team: teamName(share, m),
          label,
        }),
    ...(others.length === 0
      ? []
      : [
          m(
            msg(
              "It was shared with this team first, so this also ends sharing with {teams}. To keep them, remove the members of {team} instead.",
            ),
            {
              team: teamName(share, m),
              teams: others.map((other) => teamName(other, m)).join(", "),
            },
          ),
        ]),
    m(
      msg(
        "This does not undo access that somebody created with a terminal. Check the paired devices under Sharing & access.",
      ),
    ),
  ].join(" ");
}

const failedSteps = {
  check: msg("Could not check how this environment is shared."),
  start: msg("Connect could not start sharing."),
  approve: msg("The environment did not approve sharing."),
  complete: msg("Connect could not finish the change."),
  members: msg("Could not change who has access."),
  confirm: msg("The environment did not turn access on."),
  end: msg("The environment did not end access."),
  unlist: msg("Sharing stopped on this machine. Connect still needs to remove the listing."),
} satisfies Record<SharingStep, string>;

/** Whether trying again can finish stopping. The first share of a machine takes its administrator. */
export const canFinishStopping = ({ step, error }: SharingFailure) =>
  step !== "unlist" || error.reason !== "installation-admin-required";

const unlistHelp: Partial<Record<PersonalHostErrorReason, string>> = {
  "installation-admin-required": msg(
    "Ask an installation administrator to disable it in Connect, under Shared environments.",
  ),
  "team-admin-required": msg("Ask an administrator of the team to make you one, then try again."),
};

export function sharingFailureText({ step, error }: SharingFailure, m: MFunctionType) {
  const help = step === "unlist" ? unlistHelp[error.reason] : undefined;
  const reason = help === undefined ? personalHostErrorText(error, m) : m(help);
  return error.reason === "https-address-required" ? reason : `${m(failedSteps[step])} ${reason}`;
}

const sharedStates = {
  pending: msg("Waiting for the environment"),
  active: msg("Shared"),
  disabled: msg("Disabled"),
} satisfies Record<SharedEnvironment["status"], string>;

/** One line of the installation's shared environments: who has it, where, and whether it works. */
export function sharedEnvironmentText(
  { anchorTeam, links, origins, status }: SharedEnvironment,
  m: MFunctionType,
) {
  const teams = [anchorTeam, ...links.filter(({ approvalId }) => approvalId !== null)].map(
    ({ name, archived }) => (archived ? m(msg("{team} (archived)"), { team: name }) : name),
  );
  return [m(sharedStates[status]), teams.join(", "), ...origins].join(" · ");
}
