import type {
  CaptainActivity,
  CaptainCounts,
  CaptainStatus,
  ListedCaptain,
} from "@t3tools/client-runtime/state/captain";
import { msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

/** The same words in the sidebar and the chat: "Needs your answer · 1 thread needs you · 2 working". */
export function captainCountsText(counts: CaptainCounts, resolve: MessageResolver): string | null {
  const parts: string[] = [];
  if (counts.asks) parts.push(resolve(msg("Needs your answer")));
  if (counts.needsYou > 0) {
    parts.push(
      resolve(
        msg("{count, plural, one {{count} thread needs you} other {{count} threads need you}}"),
        { count: counts.needsYou },
      ),
    );
  }
  if (counts.working > 0) {
    parts.push(
      counts.needsYou > 0
        ? resolve(
            msg("{count} working", { count: counts.working, $context: "a number of threads" }),
          )
        : resolve(
            msg("{count, plural, one {{count} thread working} other {{count} threads working}}"),
            {
              count: counts.working,
            },
          ),
    );
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

const ACTIVITY_TEXT: Record<CaptainActivity, string> = {
  starting: msg("Starting a thread"),
  messaging: msg("Messaging a thread"),
  checking: msg("Checking on a thread"),
  stopping: msg("Stopping a thread"),
};

export function captainStatusText(status: CaptainStatus, resolve: MessageResolver): string {
  switch (status.kind) {
    case "working":
      if (status.activity !== null) return resolve(ACTIVITY_TEXT[status.activity]);
      return status.replying ? resolve(msg("Writing a reply")) : resolve(msg("Working"));
    case "threads":
      return captainCountsText(status.counts, resolve) ?? "";
    case "unanswered":
      return resolve(msg("The captain stopped without answering."));
  }
}

/**
 * The menu entry that moves threads to a captain, null with none to move to. With one captain the
 * entry names it and is the move.
 */
export function captainMoveMenu(captains: ReadonlyArray<ListedCaptain>, resolve: MessageResolver) {
  const choices = captains.map(({ id, title }) => ({ id: `captain:${id}` as const, title }));
  const [first] = choices;
  if (first === undefined) return null;
  return choices.length === 1
    ? {
        id: first.id,
        title: resolve(msg("Move to {captain}", { captain: first.title })),
        choices: [],
      }
    : { id: "captains" as const, title: resolve(msg("Move to captain")), choices };
}

/** The captain a menu entry of `captainMoveMenu` names. It can be gone since the menu opened. */
export const captainOfMenu = (action: string, captains: ReadonlyArray<ListedCaptain>) =>
  captains.find(({ id }) => action === `captain:${id}`);
