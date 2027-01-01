import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { sharingWaitsForOwner } from "@t3tools/client-runtime/relay/team-host-sharing";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

export const useTeamShareIds = () => useAtomValue(environmentPresentations.teamShareIdsAtom);

/** Whether a team shares this environment with the user, instead of their own access to it. */
export const useIsTeamShare = (environmentId: EnvironmentId | null): boolean =>
  useAtomValue(
    environmentPresentations.teamShareIdsAtom,
    (ids) => environmentId !== null && ids.has(environmentId),
  );

export const readIsTeamShare = (environmentId: EnvironmentId): boolean =>
  appAtomRegistry.get(environmentPresentations.teamShareIdsAtom).has(environmentId);

/** Team shares this device saved that their owner has not confirmed. */
export const sharesAwaitingOwnerAtom = Atom.make((get) => {
  const next = new Set<EnvironmentId>();
  for (const [environmentId, { target }] of get(environmentCatalog.catalogValueAtom).entries) {
    if (target._tag !== "TeamHostConnectionTarget") continue;
    const state = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    if (sharingWaitsForOwner(target, state)) next.add(environmentId);
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
  return previous !== null &&
    previous.size === next.size &&
    [...next].every((id) => previous.has(id))
    ? previous
    : next;
}).pipe(Atom.withLabel("web-shares-awaiting-owner"));

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: catalog.isReady,
    presentation,
  };
}
