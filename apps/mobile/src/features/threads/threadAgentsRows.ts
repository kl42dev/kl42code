import {
  isActiveSubagentStatus,
  isTerminalSubagentStatus,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type {
  ThreadRoster,
  ThreadRosterAccess,
  ThreadRosterLink,
  ThreadRosterOrigin,
} from "@t3tools/client-runtime/state/thread-roster";
import type { OrchestrationV2Subagent } from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";

export type ThreadAgentsRow =
  | { readonly kind: "launchedFrom"; readonly key: string; readonly origin: ThreadRosterOrigin }
  | { readonly kind: "note"; readonly key: string; readonly text: string | null }
  | { readonly kind: "empty"; readonly key: string }
  | {
      readonly kind: "subagent";
      readonly key: string;
      readonly subagent: OrchestrationV2Subagent;
    }
  | { readonly kind: "linksHeading"; readonly key: string }
  | {
      readonly kind: "link";
      readonly key: string;
      readonly link: ThreadRosterLink;
      readonly hidden: boolean;
    }
  | {
      readonly kind: "hiddenToggle";
      readonly key: string;
      readonly count: number;
      readonly expanded: boolean;
    }
  | { readonly kind: "linkThread"; readonly key: string };

/** Working agents first, then ones that can still go on, then finished ones, newest first. */
function agentRank(subagent: OrchestrationV2Subagent): number {
  if (isActiveSubagentStatus(subagent.status)) return 0;
  return isTerminalSubagentStatus(subagent.status) ? 2 : 1;
}

export function buildThreadAgentsRows(input: {
  readonly roster: ThreadRoster | null;
  readonly access: ThreadRosterAccess;
  readonly showHidden: boolean;
}): ReadonlyArray<ThreadAgentsRow> {
  const { roster } = input;
  if (roster === null) return [];
  const editable = input.access === "editable";
  const rows: ThreadAgentsRow[] = [];
  if (roster.launchedFrom !== null) {
    rows.push({ kind: "launchedFrom", key: "launched-from", origin: roster.launchedFrom });
  }
  if (roster.note !== null || editable) {
    rows.push({ kind: "note", key: "note", text: roster.note?.text ?? null });
  }
  if (roster.subagents.length + roster.links.length + roster.hiddenLinks.length === 0) {
    rows.push({ kind: "empty", key: "empty" });
  }
  // The roster lists agents oldest first, and sorting is stable.
  for (const subagent of copySorted(
    [...roster.subagents].reverse(),
    (left, right) => agentRank(left) - agentRank(right),
  )) {
    rows.push({ kind: "subagent", key: subagent.id, subagent });
  }
  if (roster.links.length > 0) rows.push({ kind: "linksHeading", key: "links" });
  for (const link of roster.links) {
    rows.push({ kind: "link", key: `link:${link.id}`, link, hidden: false });
  }
  if (editable) rows.push({ kind: "linkThread", key: "link-thread" });
  if (roster.hiddenLinks.length > 0) {
    rows.push({
      kind: "hiddenToggle",
      key: "hidden",
      count: roster.hiddenLinks.length,
      expanded: input.showHidden,
    });
    if (input.showHidden) {
      for (const link of roster.hiddenLinks) {
        rows.push({ kind: "link", key: `link:${link.id}`, link, hidden: true });
      }
    }
  }
  return rows;
}
