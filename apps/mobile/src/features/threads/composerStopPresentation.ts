import type {
  ComposerStopEntry,
  ComposerStopPresentation,
  ComposerStopSnapshot,
} from "@t3tools/client-runtime/state/remote-composer-stop";
import { REMOTE_COMPOSER_STOP_MAX_TARGETS, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

type StopNotice = NonNullable<ComposerStopSnapshot["notice"]>;

export interface PresentedComposerStopEntry {
  readonly state: ComposerStopEntry["state"];
  readonly stateLabel: string;
  readonly reasonText: string | null;
  readonly destinationLabel: string | null;
  readonly runningOnLabel: string | null;
  readonly openChild: {
    readonly child: ScopedThreadRef;
    readonly label: string;
    readonly accessibilityLabel: string;
  } | null;
}

export interface PresentedComposerStopFeedback {
  readonly headline: ComposerStopPresentation["headline"];
  readonly headlineText: string;
  readonly noticeText: string | null;
  readonly entries: ReadonlyArray<PresentedComposerStopEntry>;
  readonly canDismiss: boolean;
}

export function composerStopFeedbackHeadline(
  headline: ComposerStopPresentation["headline"],
  resolve: MessageResolver = m,
): string {
  switch (headline) {
    case "pending":
      return resolve(msg("Stopping remote work…"));
    case "confirmed":
      return resolve(msg("Remote work stopped"));
    case "unverified":
      return resolve(msg("Remote stop could not be verified"));
  }
}

export function composerStopEntryStateLabel(
  state: ComposerStopEntry["state"],
  resolve: MessageResolver = m,
): string {
  switch (state) {
    case "pending":
      return resolve(msg("Stopping", { $context: "remote composer stop entry state" }));
    case "confirmed":
      return resolve(msg("Stopped", { $context: "remote composer stop entry state" }));
    case "unverified":
      return resolve(msg("Unverified", { $context: "remote composer stop entry state" }));
  }
}

export function composerStopEntryReasonLabel(
  reason: ComposerStopEntry["reason"],
  resolve: MessageResolver = m,
): string | null {
  if (reason === null) return null;
  switch (reason) {
    case "removed":
      return resolve(msg("Removed from the remote queue before it started."));
    case "cancelled":
      return resolve(msg("Cancelled before the remote agent started."));
    case "already_ended":
      return resolve(msg("This remote work had already ended."));
    case "phase_unsupported":
      return resolve(msg("Already started and cannot be stopped from here."));
    case "unproven_binding":
      return resolve(msg("Could not verify the exact remote task to stop."));
    case "stale_generation":
      return resolve(msg("Changed before stop could run."));
    case "mode_limit":
      return resolve(msg("This access mode does not allow stopping remote work."));
    case "thread_deleted":
      return resolve(msg("The remote child thread was deleted."));
    case "peer_offline":
      return resolve(msg("The remote environment is offline."));
    case "peer_unsupported":
      return resolve(msg("The remote environment does not support guarded stop."));
    case "cohort_exceeded":
      return resolve(
        msg("Too many remote tasks to stop at once. Open each child thread to stop it there."),
      );
    case "local_work":
      return resolve(msg("This thread also has local work."));
    case "unverified":
      return resolve(msg("Could not verify whether the remote work stopped."));
  }
}

export function composerStopNoticeLabel(
  notice: StopNotice | null,
  resolve: MessageResolver = m,
): string | null {
  if (notice === null) return null;
  switch (notice) {
    case "local_work":
      return resolve(msg("This thread also has local work. Press Stop again to stop it here."));
    case "unsupported":
      return resolve(msg("Stop could not be sent this way. Press Stop again."));
    case "disconnected":
      return resolve(
        msg(
          "Connection interrupted before the remote stop could be verified. Reconnect to check or try again.",
        ),
      );
  }
}

function normalizedDestinationLabel(label: string | null): string | null {
  if (label === null) return null;
  const trimmed = label.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function composerStopDestinationLabel(
  destinationLabel: string | null,
  resolve: MessageResolver = m,
): string | null {
  const environment = normalizedDestinationLabel(destinationLabel);
  if (environment === null) return null;
  return resolve(msg("Running on {environment}", { environment }));
}

export function composerStopOpenChildLabels(
  destinationLabel: string | null,
  resolve: MessageResolver = m,
): { readonly label: string; readonly accessibilityLabel: string } {
  const label = resolve(msg("Open the child thread to stop it there"));
  const environment = normalizedDestinationLabel(destinationLabel);
  const accessibilityLabel =
    environment === null
      ? label
      : resolve(msg("Open the child thread on {environment} to stop it there", { environment }));
  return { label, accessibilityLabel };
}

export function presentComposerStopFeedback(
  snapshot: ComposerStopSnapshot,
  resolve: MessageResolver = m,
): PresentedComposerStopFeedback | null {
  const feedback = snapshot.feedback;
  if (feedback === null) return null;
  const headlineText = composerStopFeedbackHeadline(feedback.headline, resolve);
  const noticeText = composerStopNoticeLabel(snapshot.notice, resolve);
  const entries = feedback.entries
    .slice(0, REMOTE_COMPOSER_STOP_MAX_TARGETS)
    .map((entry): PresentedComposerStopEntry => {
      const destinationLabel = normalizedDestinationLabel(entry.destinationLabel);
      return {
        state: entry.state,
        stateLabel: composerStopEntryStateLabel(entry.state, resolve),
        reasonText: composerStopEntryReasonLabel(entry.reason, resolve),
        destinationLabel,
        runningOnLabel: composerStopDestinationLabel(destinationLabel, resolve),
        openChild:
          entry.reverseAction.kind === "open_child"
            ? {
                child: entry.reverseAction.child,
                ...composerStopOpenChildLabels(destinationLabel, resolve),
              }
            : null,
      };
    });
  return {
    headline: feedback.headline,
    headlineText,
    noticeText,
    entries,
    canDismiss: snapshot.canDismiss,
  };
}

export function composerStopAnnouncement(
  snapshot: ComposerStopSnapshot,
  resolve: MessageResolver = m,
): string | null {
  const presented = presentComposerStopFeedback(snapshot, resolve);
  if (presented === null) return null;
  if (presented.headline === "pending") return presented.headlineText;
  if (presented.noticeText !== null) {
    return `${presented.headlineText}. ${presented.noticeText}`;
  }
  const reasons = presented.entries
    .map((entry) => entry.reasonText)
    .filter((reason): reason is string => reason !== null);
  if (reasons.length === 0) return presented.headlineText;
  return `${presented.headlineText}. ${reasons.join(" ")}`;
}
