import { RegistryContext } from "@effect/atom-react";
import { createConnectRegistryWorkflow } from "@t3tools/client-runtime/state/connectRegistry";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import { useContext, useState, useSyncExternalStore } from "react";

import { runtime } from "../lib/runtime";
import { randomUUID } from "../lib/utils";
import { library } from "./library";
import { serverEnvironment } from "./server";

/** A Connect registry view bound to the signed-in account; it resets when the account changes. */
export function useConnectRegistryWorkflow() {
  const registry = useContext(RegistryContext);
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
  return [workflow, state] as const;
}
