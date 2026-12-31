import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  getProviderUpdateRunToastView,
  type ProviderUpdateRun,
} from "./ProviderUpdateLaunchNotification.logic";
import { setMachineUpdatesOpen } from "./sidebar/updateEverythingRun";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const NO_CHECKS: ReadonlyMap<EnvironmentId, ProviderCheck> = new Map();
/** Running, or why the last one failed. */
export type ProviderCheck = { readonly failure: string | null };

const providerChecksAtom = Atom.make(NO_CHECKS).pipe(
  Atom.keepAlive,
  Atom.withLabel("provider-update-checks"),
);

/** Machines still looking for newer provider versions, and those that could not. */
export const useProviderChecks = () => useAtomValue(providerChecksAtom);

function setCheck(environmentId: EnvironmentId, check: ProviderCheck | null) {
  appAtomRegistry.update(providerChecksAtom, (current) => {
    const next = new Map(current);
    if (check === null) next.delete(environmentId);
    else next.set(environmentId, check);
    return next;
  });
}

// A repeat request, from any control, must not start a second model rediscovery while one runs.
let checkInFlight: Promise<void> | null = null;
const checkOnce = (check: () => Promise<void>) =>
  (checkInFlight ??= check().finally(() => {
    checkInFlight = null;
  }));

// `refreshModels` always drops the server's hour-long latest-version cache. `modelCatalogOnly`
// drops it only when the model manifest changed.
export function useCheckProviderUpdates() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const check = async (quiet: boolean) => {
    const failures = await Promise.all(
      environments
        .filter(
          (environment) =>
            environment.connection.phase === "connected" &&
            manageableIds.has(environment.environmentId),
        )
        .map(async ({ environmentId, label }) => {
          setCheck(environmentId, { failure: null });
          const result = await refreshProviders({
            environmentId,
            input: { refreshModels: true },
          });
          if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) {
            setCheck(environmentId, null);
            return [];
          }
          const failure =
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("Refresh failed.");
          setCheck(environmentId, { failure });
          return [`${label}: ${failure}`];
        }),
    );
    const lines = failures.flat();
    if (quiet || lines.length === 0) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt("Could not check provider updates"),
        description: <span className="whitespace-pre-line">{lines.join("\n")}</span>,
      }),
    );
  };

  return ({ quiet = false }: { readonly quiet?: boolean } = {}) => checkOnce(() => check(quiet));
}

export function useOpenMachineUpdates() {
  const checkProviderUpdates = useCheckProviderUpdates();
  return () => {
    setMachineUpdatesOpen(true);
    // A machine that cached an older latest version adds its providers while the view is open.
    void checkProviderUpdates({ quiet: true });
  };
}

export function useProviderUpdates() {
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const providersByEnvironment = useEnvironmentProviders();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const machines = environments.flatMap((environment) => {
    const providers = providersByEnvironment.get(environment.environmentId) ?? [];
    if (
      environment.connection.phase !== "connected" ||
      !manageableIds.has(environment.environmentId)
    ) {
      return [];
    }
    const candidates = collectProviderUpdateCandidates(providers).filter((candidate) =>
      canOneClickUpdateProviderCandidate(candidate, providers),
    );
    return candidates.length > 0
      ? [{ environmentId: environment.environmentId, label: environment.label, candidates }]
      : [];
  });

  /** Every machine, or only `only`. */
  const updateAll = async ({
    quiet = false,
    environmentId: only,
    onProviderDone,
  }: {
    readonly quiet?: boolean;
    readonly environmentId?: EnvironmentId;
    readonly onProviderDone?: () => void;
  } = {}) => {
    const updated = machines.filter(
      (machine) => only === undefined || machine.environmentId === only,
    );
    const runs = await Promise.all(
      updated.flatMap(({ environmentId, label, candidates }) =>
        candidates.map(async ({ driver, instanceId }): Promise<ProviderUpdateRun> => {
          const result = await updateProvider({
            environmentId,
            input: { provider: driver, instanceId },
          });
          onProviderDone?.();
          return { environmentId, machineLabel: label, driver, instanceId, result };
        }),
      ),
    );
    const view = quiet ? null : getProviderUpdateRunToastView(runs);
    if (view) {
      toastManager.add(
        stackedThreadToast({
          ...view,
          description: <span className="whitespace-pre-line">{view.description}</span>,
        }),
      );
    }
    return runs;
  };

  return { machines, updateAll };
}

export function ProviderUpdatesAction() {
  const { machines, updateAll } = useProviderUpdates();
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  if (machines.length === 0 && !isPending) {
    return null;
  }

  const handleUpdate = async () => {
    if (pending.current) return;
    pending.current = true;
    setIsPending(true);
    await settlePromise(() => updateAll());
    pending.current = false;
    setIsPending(false);
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={isPending}
            onClick={() => void handleUpdate()}
          >
            {isPending ? <T>Updating…</T> : <T>Update all</T>}
          </Button>
        }
      />
      <TooltipPopup side="top">
        {machines.map((machine) => (
          <div key={machine.environmentId}>
            {machine.label}:{" "}
            {machine.candidates
              .map((candidate) => PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver)
              .join(", ")}
          </div>
        ))}
      </TooltipPopup>
    </Tooltip>
  );
}
