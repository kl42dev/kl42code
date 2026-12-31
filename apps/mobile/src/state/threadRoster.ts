import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EditThreadRosterInput } from "@t3tools/client-runtime/operations";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createThreadRosterAtoms,
  type ThreadRoster,
  type ThreadRosterAccess,
} from "@t3tools/client-runtime/state/thread-roster";
import {
  resolveThreadRosterPillSegment,
  type SubagentPillSegment,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../components/ui/Dialog";
import { environmentCatalog } from "../connection/catalog";
import { m } from "../i18n/messages";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

const threadRoster = createThreadRosterAtoms({
  threadOutlineAtom: environmentThreadDetails.threadOutlineAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  permissionAtom: threadEnvironment.editRosterPermissionAtom,
});

const NO_ROSTER_ATOM = Atom.make<ThreadRoster | null>(null).pipe(
  Atom.withLabel("mobile-thread-roster:none"),
);
const NO_ACTIVE_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-roster-active-count:none"),
);
const NO_ACCESS_ATOM = Atom.make<ThreadRosterAccess>("unsupported").pipe(
  Atom.withLabel("mobile-thread-roster-access:none"),
);
const NO_TURN_ATOM = Atom.make<ThreadTurnSubagents | null>(null).pipe(
  Atom.withLabel("mobile-thread-turn-subagents:none"),
);

/** The thread's subagents, linked threads, origin and note; null until its detail loads. */
export function useThreadRoster(ref: ScopedThreadRef | null): ThreadRoster | null {
  return useAtomValue(ref === null ? NO_ROSTER_ATOM : threadRoster.rosterAtom(ref));
}

/** What the thread's floating pill says about its agents, or null when it has nothing to say. */
export function useThreadRosterPill(ref: ScopedThreadRef | null): SubagentPillSegment | null {
  const messages = useMessages();
  const activeCount = useAtomValue(
    ref === null ? NO_ACTIVE_COUNT_ATOM : threadRoster.activeCountAtom(ref),
  );
  const turn = useAtomValue(
    ref === null ? NO_TURN_ATOM : environmentThreadDetails.turnSubagentsAtom(ref),
  );
  return resolveThreadRosterPillSegment(activeCount, turn, messages);
}

export function useThreadRosterAccess(environmentId: EnvironmentId | null): ThreadRosterAccess {
  return useAtomValue(
    environmentId === null ? NO_ACCESS_ATOM : threadRoster.accessAtom(environmentId),
  );
}

type DistributiveOmit<Value, Key extends PropertyKey> = Value extends unknown
  ? Omit<Value, Key>
  : never;
export type ThreadRosterEdit = DistributiveOmit<EditThreadRosterInput, "threadId" | "commandId">;

/** Changes one thread's links and note. Resolves to whether the server took the change. */
export function useEditThreadRoster(ref: ScopedThreadRef) {
  const run = useAtomCommand(threadEnvironment.editRoster, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const edit = async (change: ThreadRosterEdit, failureTitle: string): Promise<boolean> => {
    setPending(true);
    const result = await run({
      environmentId: ref.environmentId,
      input: { ...change, threadId: ref.threadId },
    });
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        failureTitle,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      );
    }
    return false;
  };
  return { edit, pending };
}
