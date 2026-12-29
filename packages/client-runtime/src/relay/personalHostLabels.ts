import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { resolveMarkedText } from "../errors/translatable.ts";
import type { PersonalHostError, PersonalHostErrorReason } from "./personalHostClient.ts";
import type {
  PersonalHostConnectSummary,
  PersonalHostEligibility,
  PersonalHostRow,
} from "./personalHostSettings.ts";

const errorMessages = {
  "signed-out": msg("Your WS Connect session ended. Sign in again."),
  "session-changed": msg("The signed-in account changed. Try again."),
  "relay-unavailable": msg("WS Connect could not be reached. Try again."),
  "relay-refused": msg("WS Connect refused the request."),
  "proof-failed": msg("This device could not prove its identity. Try again."),
  "not-enrolled": msg("This environment is no longer in your account. Refresh the list."),
  "enrollment-changed": msg("This environment changed on another device. Refresh and try again."),
  "owned-by-another-account": msg("This environment belongs to another WS Connect account."),
  unreachable: msg("Cannot reach the environment from this device."),
  "mixed-content": msg(
    "This browser page uses HTTPS and the environment only has HTTP addresses. Use the desktop or mobile app, or add an HTTPS address.",
  ),
  "wrong-host": msg("A different environment answered at the saved address."),
  incompatible: msg("This app and the environment run incompatible versions."),
  "host-refused": msg(
    "The environment refused the sign-in. Enroll it again from a trusted device.",
  ),
  "host-permission": msg("This device does not have permission to change the environment."),
  "host-conflict": msg(
    "The environment is already enrolled with a different account or relay. Remove it there first.",
  ),
  "invalid-details": msg(
    "Check the name and addresses. Use HTTPS, or HTTP on a private network, with at most 8 addresses.",
  ),
  "review-mismatch": msg("The environment confirmed different details. Nothing was added."),
  "save-failed": msg("Could not save the environment on this device."),
} satisfies Record<PersonalHostErrorReason, string>;

export function personalHostErrorText(error: PersonalHostError, m: MFunctionType): string {
  return error.i18nMessage === undefined
    ? m(errorMessages[error.reason])
    : resolveMarkedText(error.i18nMessage, m);
}

export function personalHostStatusText(
  row: Pick<PersonalHostRow, "status" | "error" | "connecting" | "signInAgain">,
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
      return row.signInAgain
        ? m(msg("Saved, but the environment ended this device’s session."))
        : m(msg("Already saved"));
    default:
      return m(errorMessages[row.status]);
  }
}

const eligibilityMessages = {
  checking: msg("Checking…"),
  eligible: msg("Ready to enroll"),
  disconnected: msg("Connect to this environment to manage it."),
  "no-access": msg("Needs a device with full access to this environment."),
  "update-required": msg("Update T3 Code on this environment to enroll it."),
  "not-saved": msg("Not saved on this device."),
} satisfies Record<PersonalHostEligibility, string>;

export function personalHostEligibilityText(
  eligibility: PersonalHostEligibility,
  m: MFunctionType,
): string {
  return m(eligibilityMessages[eligibility]);
}

export function personalHostSummaryText(
  summary: PersonalHostConnectSummary,
  m: MFunctionType,
): string {
  return [
    summary.connected > 0 && m(msg("Connected: {count}"), { count: summary.connected }),
    summary.saved > 0 && m(msg("Already saved: {count}"), { count: summary.saved }),
    summary.unreachable > 0 && m(msg("Not reachable: {count}"), { count: summary.unreachable }),
    summary.failed > 0 && m(msg("Failed: {count}"), { count: summary.failed }),
  ]
    .filter((part) => part !== false)
    .join(" · ");
}

/** What removing does. Skipping the host leaves its sessions open, so the text has to say so. */
export function personalHostRemovalText(label: string, relayOnly: boolean, m: MFunctionType) {
  return relayOnly
    ? m(
        msg(
          "{label} leaves your account, but it cannot be told from here. Devices already signed in to it keep their access until you remove it while it is connected, or revoke them under Sharing & access on that environment.",
        ),
        { label },
      )
    : m(
        msg(
          "{label} leaves your account, and devices that connected through your account are signed out of it, including this one if it did. Devices paired with a code stay connected.",
        ),
        { label },
      );
}

export function personalHostAccessNote(m: MFunctionType) {
  return m(
    msg(
      "Signing out of WS Connect or closing your account does not sign devices out of your environments. To keep a device out, revoke it under Sharing & access and end its WS Connect session, or remove the environment here.",
    ),
  );
}

export function personalHostReEnrollNote(m: MFunctionType) {
  return m(msg("Devices that are already connected stay signed in when you change these details."));
}
