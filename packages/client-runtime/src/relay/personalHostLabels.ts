import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { resolveMarkedText } from "../errors/translatable.ts";
import type {
  PersonalHostError,
  PersonalHostErrorReason,
  PersonalHostRemoval,
} from "./personalHostClient.ts";
import type { PersonalHostEligibility, PersonalHostRow } from "./personalHostSettings.ts";

const errorMessages = {
  "signed-out": msg("Your Connect session ended. Sign in again."),
  "session-changed": msg("The signed-in account changed. Try again."),
  "relay-unavailable": msg("The Connect relay could not be reached. Try again."),
  "relay-refused": msg("The Connect relay refused the request."),
  "proof-failed": msg("This device could not prove its identity. Try again."),
  "not-enrolled": msg("This environment is no longer in your account. Refresh the list."),
  "enrollment-changed": msg("This environment changed on another device. Refresh and try again."),
  "owned-by-another-account": msg("This environment belongs to another Connect account."),
  unreachable: msg("Cannot reach the environment from this device."),
  "mixed-content": msg(
    "This browser page uses HTTPS and the environment only has HTTP addresses. Use the desktop or mobile app, or add an HTTPS address.",
  ),
  "wrong-host": msg("A different environment answered at the saved address."),
  incompatible: msg("This app and the environment run incompatible versions."),
  "host-refused": msg(
    "The environment refused the sign-in. Add it to your account again from a device that has access to it.",
  ),
  "host-permission": msg("This device does not have permission to change the environment."),
  "host-conflict": msg(
    "The environment already belongs to a different Connect account or relay. Remove it there first.",
  ),
  "invalid-details": msg(
    "Check the name and addresses. Use HTTPS, or HTTP on a private network, with at most 8 addresses.",
  ),
  "review-mismatch": msg("The environment confirmed different details. Nothing was added."),
  "save-failed": msg("Could not save the environment on this device."),
  "changed-elsewhere": msg(
    "This environment was changed in another window, and that change was kept. Reload this window, then try again.",
  ),
  "cleanup-failed": msg(
    "The sign-in was not saved, but the access this device received could not be deleted. It is not used, and the app tries to delete it again the next time it starts.",
  ),
  "team-admin-required": msg("You need to be an administrator of this team."),
  "installation-admin-required": msg("An installation administrator is required."),
  "https-address-required": msg(
    "Check the addresses. Sharing with a team needs HTTPS addresses, at most 8.",
  ),
} satisfies Record<PersonalHostErrorReason, string>;

export function personalHostErrorText(error: PersonalHostError, m: MFunctionType): string {
  return error.i18nMessage === undefined
    ? m(errorMessages[error.reason])
    : resolveMarkedText(error.i18nMessage, m);
}

export function personalHostStatusText(
  row: Pick<PersonalHostRow, "status" | "error" | "connecting">,
  m: MFunctionType,
): string {
  if (row.connecting) return m(msg("Connecting…"));
  if (row.error) return personalHostErrorText(row.error, m);
  switch (row.status) {
    case "checking":
      return m(msg("Checking…"));
    case "reachable":
      return m(msg("Reachable from this device"));
    case "already-saved":
      return m(msg("Already saved"));
    default:
      return m(errorMessages[row.status]);
  }
}

const eligibilityMessages = {
  checking: msg("Checking…"),
  eligible: msg("Ready to add to your account"),
  disconnected: msg("Connect to this environment to manage it."),
  "no-access": msg("Needs a device with full access to this environment."),
  "update-required": msg("Update T3 Code on this environment first."),
  "enrolled-elsewhere": msg(
    "Enrolled with another Connect account or relay. Remove it from there, or revoke its devices under Sharing & access on that environment.",
  ),
  "check-failed": msg("Could not check whether this environment is already enrolled."),
} satisfies Record<PersonalHostEligibility, string>;

export function personalHostEligibilityText(
  eligibility: PersonalHostEligibility,
  m: MFunctionType,
): string {
  return m(eligibilityMessages[eligibility]);
}

const removalMessages = {
  host: msg(
    "{label} leaves your account, and devices that connected through your account are signed out of it, including this one if it did. Devices paired with a code stay connected.",
  ),
  "account-only": msg(
    "{label} leaves your account, but it cannot be told from here. Devices already signed in to it keep their access until you remove it while it is connected, or revoke them under Sharing & access on that environment.",
  ),
  "host-only": msg(
    "{label} is no longer in your account, but it still accepts devices that connected through it. Those devices are signed out, including this one if it did. Devices paired with a code stay connected.",
  ),
} satisfies Record<PersonalHostRemoval["mode"], string>;

/** What removing does. Skipping the host leaves its sessions open, so the text has to say so. */
export function personalHostRemovalText(
  label: string,
  { mode }: Pick<PersonalHostRemoval, "mode">,
  m: MFunctionType,
) {
  return m(removalMessages[mode], { label });
}

/** Explains why an environment outside the account can still be removed. */
export function personalHostLeftoverNote(m: MFunctionType) {
  return m(msg("Not in your account, but still enrolled on the environment."));
}

export function personalHostAccessNote(m: MFunctionType) {
  return m(
    msg(
      "Signing out of Connect or closing your account does not sign devices out of your environments. To keep a device out, revoke it under Sharing & access and end its Connect session, or remove the environment here.",
    ),
  );
}

export function personalHostReEnrollNote(m: MFunctionType) {
  return m(msg("Devices that are already connected stay signed in when you change these details."));
}
