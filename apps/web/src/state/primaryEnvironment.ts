import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const primaryEnvironmentIdAtom = Atom.make((get) => {
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (entry.target._tag === "PrimaryConnectionTarget") {
      return environmentId;
    }
  }
  return null;
}).pipe(Atom.withLabel("web-primary-environment-id"));

export const hostEnvironmentIdAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-host-environment-id"),
);

// This computer's environment: the primary, else a connection to the service sharing the app's T3 home.
export function createLocalEnvironmentIdAtom(input: {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly hostEnvironmentIdAtom: Atom.Atom<string | null>;
  readonly catalogValueAtom: Atom.Atom<{ readonly entries: ReadonlyMap<EnvironmentId, unknown> }>;
}) {
  return Atom.make((get) => {
    const primaryEnvironmentId = get(input.primaryEnvironmentIdAtom);
    if (primaryEnvironmentId !== null) return primaryEnvironmentId;
    const hostEnvironmentId = get(input.hostEnvironmentIdAtom);
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      if (environmentId === hostEnvironmentId) return environmentId;
    }
    return null;
  }).pipe(Atom.withLabel("web-local-environment-id"));
}

export const localEnvironmentIdAtom = createLocalEnvironmentIdAtom({
  primaryEnvironmentIdAtom,
  hostEnvironmentIdAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
});

// Tells "no host ID" apart from a lookup still in flight; both read as null above.
export const hostEnvironmentIdSettledAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-host-environment-id-settled"),
);

export const localEnvironmentRegistrationPendingAtom = Atom.make((get) => {
  if (get(localEnvironmentIdAtom) !== null) return false;
  // The served origin or desktop backend is expected even before discovery registers its ID.
  if (!isHostedStaticApp() && !isLocalEnvironmentDisabled()) return true;
  return (
    typeof window !== "undefined" &&
    window.desktopBridge?.getHostEnvironmentId !== undefined &&
    !get(hostEnvironmentIdSettledAtom)
  );
}).pipe(Atom.withLabel("web-local-environment-registration-pending"));

export function startHostEnvironmentLookup(): void {
  const lookup = window.desktopBridge?.getHostEnvironmentId?.();
  if (lookup === undefined) {
    appAtomRegistry.set(hostEnvironmentIdSettledAtom, true);
    return;
  }
  void lookup
    .then((environmentId) => appAtomRegistry.set(hostEnvironmentIdAtom, environmentId))
    .catch(() => {})
    .finally(() => appAtomRegistry.set(hostEnvironmentIdSettledAtom, true));
}
