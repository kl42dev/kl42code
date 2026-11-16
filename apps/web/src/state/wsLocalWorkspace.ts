import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { isThisComputersServer } from "../components/chat/wsLocalPaths";
import { environmentCatalog } from "../connection/catalog";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "./primaryEnvironment";

/**
 * WS: the environment that opens folders on this computer as projects. The bundled
 * environment stays first; with it off, the paired service sharing this T3 home takes over.
 */
export function localWorkspaceEnvironmentId(input: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentIds: Iterable<EnvironmentId>;
  readonly hostEnvironmentId: string | null;
  readonly isDesktopRenderer: boolean;
}): EnvironmentId | null {
  if (input.primaryEnvironmentId !== null) return input.primaryEnvironmentId;
  for (const environmentId of input.environmentIds) {
    if (isThisComputersServer({ ...input, environmentId })) return environmentId;
  }
  return null;
}

export const localWorkspaceEnvironmentIdAtom = Atom.make((get) =>
  localWorkspaceEnvironmentId({
    primaryEnvironmentId: get(primaryEnvironmentIdAtom),
    environmentIds: get(environmentCatalog.catalogValueAtom).entries.keys(),
    hostEnvironmentId: get(hostEnvironmentIdAtom),
    isDesktopRenderer: typeof window !== "undefined" && window.desktopBridge !== undefined,
  }),
).pipe(Atom.withLabel("web-ws-local-workspace-environment-id"));
