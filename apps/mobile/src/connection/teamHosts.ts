import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { createTeamHostSettings } from "@t3tools/client-runtime/relay/team-host-settings";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { loadPreferences, updatePreferences } from "../persistence/imperative";
import type { TeamHostIntent } from "../persistence/mobile-preferences";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { connectionAtomRuntime } from "./runtime";

export const teamHosts = createTeamHostSettings(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

/**
 * Earlier versions kept the servers a user had connected as preferences. Saves each one that is
 * still shared under the same approval as an environment, once its account has listed them.
 */
export function installTeamHostIntentMigration(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): () => void {
  let dispose = () => {};
  let disposed = false;
  const migrate = (intents: ReadonlyArray<TeamHostIntent>) => {
    const pending = new Set(intents);
    const readyAtom = Atom.make((get) => {
      const session = get(managedRelaySessionAtom);
      if (session?.kind !== "ws-connect") return null;
      const owned = [...pending].filter(
        (intent) =>
          intent.relayOrigin === session.registryOrigin && intent.accountId === session.accountId,
      );
      // Reading the view lists the servers, so an account without saved choices costs nothing.
      const view = owned.length === 0 ? null : get(teamHosts.view);
      return view?.status === "ready" && view.listing?.accountId === session.accountId
        ? { owned, rows: view.rows }
        : null;
    }).pipe(Atom.withLabel("mobile:team-host-intents"));
    const run = async () => {
      const ready = registry.get(readyAtom);
      if (disposed || ready === null) return;
      for (const intent of ready.owned) pending.delete(intent);
      for (const intent of ready.owned) {
        const row = ready.rows.find(
          ({ target }) =>
            target.teamId === intent.teamId &&
            target.enrollmentId === intent.enrollmentId &&
            (target.approvalId ?? null) === intent.approvalId,
        );
        // A choice that could not be saved waits for the next listing or start.
        if (row && !(await teamHosts.connect(registry, row.key))) pending.add(intent);
      }
      await updatePreferences(() => ({ teamHostIntents: [...pending] }));
    };
    // Connecting writes the view this listener reads; run it after the current notification.
    return registry.subscribe(readyAtom, () => queueMicrotask(() => void run()), {
      immediate: true,
    });
  };
  void loadPreferences().then(
    ({ teamHostIntents = [] }) => {
      if (!disposed && teamHostIntents.length > 0) dispose = migrate(teamHostIntents);
    },
    () => {},
  );
  return () => {
    disposed = true;
    dispose();
  };
}
