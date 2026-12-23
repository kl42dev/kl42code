import { RegistryContext } from "@effect/atom-react";
import {
  createConnectRegistryWorkflow,
  type ConnectRegistryListOptions,
} from "@t3tools/client-runtime/state/connectRegistry";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import { useHasConnectRegistryPublicConfig } from "../cloud/wsConnect";
import { runtime } from "../lib/runtime";
import { randomUUID } from "../lib/utils";
import { library } from "./library";
import { serverEnvironment } from "./server";

/** A Connect registry view backed by the shared per-account/space store; resets on account switch. */
export function useConnectRegistryWorkflow(options?: {
  readonly include?: ConnectRegistryListOptions;
  readonly enabled?: boolean;
  readonly scope?: ConnectRegistryScope | null;
}) {
  const registry = useContext(RegistryContext);
  const enabled = useHasConnectRegistryPublicConfig() && (options?.enabled ?? true);
  const wantPackages = options?.include?.packages ?? true;
  const wantProjects = options?.include?.projects ?? true;
  const scope = options?.scope ?? null;
  const [workflow] = useState(() =>
    createConnectRegistryWorkflow({
      registry,
      run: (effect) => runtime.runPromiseExit(effect),
      commands: library,
      portableAvailable: (environmentId) =>
        supportsLibraryPortable(registry.get(serverEnvironment.configValueAtom(environmentId))),
      newProjectId: randomUUID,
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers visible list demand and loads the current Connect registry space
  useEffect(() => {
    if (!enabled) return;
    const include = { packages: wantPackages, projects: wantProjects };
    if (scope !== null && state.space !== scope) {
      void workflow.selectSpace(state.scopeVersion, scope, include);
      return;
    }
    const stop = workflow.observeLists(include);
    void workflow.ensureLoaded(state.scopeVersion, include);
    return stop;
  }, [enabled, workflow, scope, state.space, state.scopeVersion, wantPackages, wantProjects]);
  return [workflow, state] as const;
}
