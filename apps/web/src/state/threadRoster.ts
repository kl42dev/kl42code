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
  type ThreadRosterOrigin,
} from "@t3tools/client-runtime/state/thread-roster";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { m } from "../i18n/messages";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

const threadRoster = createThreadRosterAtoms({
  threadOutlineAtom: environmentThreadDetails.threadOutlineAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  lineageChildrenAtom: environmentThreadShells.lineageChildrenAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  permissionAtom: threadEnvironment.editRosterPermissionAtom,
});

/** The thread's subagents, linked threads, origin and note; null until its detail loads. */
export function useThreadRoster(ref: ScopedThreadRef): ThreadRoster | null {
  return useAtomValue(threadRoster.rosterAtom(ref));
}

const NO_ROSTER_ATOM = Atom.make<ThreadRoster | null>(null).pipe(
  Atom.withLabel("web-thread-roster:none"),
);

/** The thread whose agent launched this one, without waking the reader for other roster changes. */
export function useThreadLaunchedFrom(ref: ScopedThreadRef | null): ThreadRosterOrigin | null {
  return useAtomValue(
    ref === null ? NO_ROSTER_ATOM : threadRoster.rosterAtom(ref),
    (roster) => roster?.launchedFrom ?? null,
  );
}

export function useThreadRosterAccess(environmentId: EnvironmentId): ThreadRosterAccess {
  return useAtomValue(threadRoster.accessAtom(environmentId));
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
      const description = thrownErrorMessage(squashAtomCommandFailure(result), m);
      toastManager.add({
        type: "error",
        title: failureTitle,
        ...(description === null ? {} : { description }),
      });
    }
    return false;
  };
  return { edit, pending };
}
