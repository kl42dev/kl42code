import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { environmentPresentations } from "./presentation";
import { hostEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";

export function activeConnectionRoute(
  entry: ConnectionCatalogEntry,
  activeTarget: ConnectionTarget | null,
): ConnectionRoute {
  const routes = connectionRoutes(entry);
  const activeId = activeTarget === null ? null : connectionRouteId(activeTarget);
  return routes.find((route) => connectionRouteId(route.target) === activeId) ?? routes[0]!;
}

/**
 * Whether the environment runs on this client's machine, so its loopback is the client's loopback.
 * An SSH route's loopback address is the forward, not the server, so it counts as remote.
 */
export function isClientHostEnvironment(
  environmentId: EnvironmentId,
  hostEnvironmentId: string | null,
  route: ConnectionRoute | null,
  isDesktopRenderer: boolean,
): boolean {
  if (isDesktopRenderer && environmentId === hostEnvironmentId) return true;
  if (route === null) return false;
  if (
    isDesktopRenderer &&
    (route.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(route.target))
  ) {
    return true;
  }
  return connectionRouteKind(route) === "loopback";
}

export const clientHostEnvironmentAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const entry = get(environmentPresentations.presentationAtom(environmentId))?.entry ?? null;
    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    return isClientHostEnvironment(
      environmentId,
      get(hostEnvironmentIdAtom),
      entry === null ? null : activeConnectionRoute(entry, prepared?.target ?? null),
      typeof window !== "undefined" && window.desktopBridge !== undefined,
    );
  }),
);
