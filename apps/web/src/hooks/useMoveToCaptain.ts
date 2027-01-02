import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type CaptainMove,
  canRemoveFromCaptain,
  captainsFor,
  moveThreadsWithOneUndo,
} from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { inTeamScope } from "@t3tools/client-runtime/state/team-scope";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentCaptainsEnabled, readThreadShell } from "../state/entities";
import { readTeamScope } from "../state/teamScope";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { showThreadUndoNotice } from "./showThreadUndoNotice";

/** The captains the sidebar covers that take threads now, the newest first. */
const readCaptains = () =>
  inTeamScope(
    readTeamScope(),
    appAtomRegistry.get(environmentThreadShells.listedCaptainsAtom),
  ).filter(({ environmentId }) => readEnvironmentCaptainsEnabled(environmentId));

/** The captains these threads can move to now, the newest first. */
export const readCaptainsFor = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  captainsFor(threads, readCaptains());

/** The captain that runs this thread and can give it back. Null for other threads. */
export function readReturningCaptainId(thread: EnvironmentThreadShell): ThreadId | null {
  const { parentThreadId } = thread.lineage;
  return parentThreadId !== null &&
    canRemoveFromCaptain(thread.source, parentThreadId) &&
    readThreadShell(scopeThreadRef(thread.environmentId, parentThreadId))?.captain
    ? parentThreadId
    : null;
}

/** Moves threads to a captain, or takes them back from the one that runs them. Both can be undone. */
export function useMoveToCaptain() {
  const assign = useAtomCommand(threadEnvironment.assignCaptain, { reportFailure: false });
  return (threads: ReadonlyArray<ScopedThreadRef>, move: CaptainMove) => {
    const failureTitle = (direction: CaptainMove) =>
      "to" in direction
        ? m(msg("Could not move the thread to the captain"))
        : m(msg("Could not remove the thread from the captain"));
    void moveThreadsWithOneUndo(
      "to" in move ? threads.filter((ref) => !readThreadShell(ref)?.captain) : threads,
      move,
      {
        send: (ref, direction) =>
          assign({
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId, move: direction },
          }),
        failed: (direction, error) =>
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: failureTitle(direction),
              description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
            }),
          ),
        showUndo: (notice) =>
          showThreadUndoNotice({
            ...notice,
            failureTitle: failureTitle("to" in move ? { from: move.to } : { to: move.from }),
          }),
      },
    );
  };
}

export const threadRefsOf = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id));
