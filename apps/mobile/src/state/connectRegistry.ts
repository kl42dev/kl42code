import { RegistryContext } from "@effect/atom-react";
import {
  createConnectRegistryWorkflow,
  type ConnectRegistryListOptions,
} from "@t3tools/client-runtime/state/connectRegistry";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import { hasConnectRegistryPublicConfig } from "../features/cloud/publicConfig";
import { runtime } from "../lib/runtime";
import { uuidv4 } from "../lib/uuid";
import { library } from "./library";
import { serverEnvironment } from "./server";

/** A Connect registry view backed by the shared per-account/space store; resets on account switch. */
export function useConnectRegistryWorkflow(options?: {
  readonly include?: ConnectRegistryListOptions;
  readonly enabled?: boolean;
}) {
  const registry = useContext(RegistryContext);
  const enabled = hasConnectRegistryPublicConfig() && (options?.enabled ?? true);
  const wantPackages = options?.include?.packages ?? true;
  const wantProjects = options?.include?.projects ?? true;
  const [workflow] = useState(() =>
    createConnectRegistryWorkflow({
      registry,
      run: (effect) => runtime.runPromiseExit(effect),
      commands: library,
      portableAvailable: (environmentId) =>
        supportsLibraryPortable(registry.get(serverEnvironment.configValueAtom(environmentId))),
      newProjectId: uuidv4,
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the shared Connect registry store when a panel is shown or the account or space changes
  useEffect(() => {
    if (!enabled) return;
    void workflow.ensureLoaded(state.scopeVersion, {
      packages: wantPackages,
      projects: wantProjects,
    });
  }, [enabled, workflow, state.scopeVersion, wantPackages, wantProjects]);
  return [workflow, state] as const;
}
