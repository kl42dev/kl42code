import { useAtomValue } from "@effect/atom-react";
import { useSyncExternalStore } from "react";

import { environmentIdsKey } from "~/state/environmentAtomList";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { environmentUpdateStatesAtom } from "~/state/server";
import {
  resolveUpdatePace,
  resolveUpdateRunMachineStatus,
  type UpdateRunMachine,
  type UpdateRunMachineView,
} from "./updateEverything.logic";

/** The time, renewed every `intervalMs`; null keeps it still. */
export function useNow(intervalMs: number | null): number {
  const step = intervalMs ?? 60_000;
  const subscribe = (onChange: () => void) => {
    if (intervalMs === null) return () => {};
    const timer = setInterval(onChange, intervalMs);
    return () => clearInterval(timer);
  };
  return useSyncExternalStore(subscribe, () => Math.floor(Date.now() / step) * step);
}

/** Resolves each machine's status and pace once, for the sidebar and the update view alike. */
export function useUpdateRunViews(
  machines: ReadonlyArray<UpdateRunMachine>,
): (now: number) => ReadonlyArray<UpdateRunMachineView> {
  const updateStates = useAtomValue(
    environmentUpdateStatesAtom(
      environmentIdsKey(machines.map(({ environmentId }) => environmentId)),
    ),
  );
  const connected = new Set(useConnectedEnvironmentIds());
  return (now) =>
    machines.map((machine, index) => {
      const status = resolveUpdateRunMachineStatus(machine, updateStates[index]!);
      return {
        machine,
        status,
        pace: resolveUpdatePace({
          status,
          progressAt: machine.progressAt ?? machine.startedAt,
          connected: connected.has(machine.environmentId),
          now,
        }),
      };
    });
}
