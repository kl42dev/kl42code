import type { TeamHostConnection, TeamHostTarget } from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { createTeamHostSettings } from "@t3tools/client-runtime/relay/team-host-settings";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { AppState } from "react-native";

import { loadPreferences, updatePreferences } from "../persistence/imperative";
import { appAtomRegistry } from "../state/atom-registry";
import { connectionAtomRuntime } from "./runtime";
import {
  planTeamHostRestore,
  teamHostIntentFor,
  withoutTeamHostIntent,
  withoutTeamHostIntents,
  withTeamHostIntent,
  type TeamHostIntent,
} from "./teamHostRestore";

const settings = createTeamHostSettings(connectionAtomRuntime, "mobile");

/** Null until the saved intents load, so nothing restores from a partial list. */
const intentsAtom = Atom.make<ReadonlyArray<TeamHostIntent> | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:team-host-intents"),
);

let storageQueue = Promise.resolve();
const enqueueStorage = (operation: () => Promise<void>) => {
  storageQueue = storageQueue.then(operation).catch((error: unknown) => {
    console.warn("[team-hosts] could not persist team host intents", error);
  });
};

function updateIntents(
  registry: AtomRegistry.AtomRegistry,
  change: (intents: ReadonlyArray<TeamHostIntent>) => ReadonlyArray<TeamHostIntent>,
) {
  const current = registry.get(intentsAtom);
  if (current !== null) registry.set(intentsAtom, change(current));
  enqueueStorage(async () => {
    const next = await updatePreferences((preferences) => ({
      teamHostIntents: change(preferences.teamHostIntents ?? []),
    }));
    registry.set(intentsAtom, next.teamHostIntents ?? []);
  });
}

function sessionIntent(
  registry: AtomRegistry.AtomRegistry,
  host: Parameters<typeof teamHostIntentFor>[1],
) {
  const session = registry.get(managedRelaySessionAtom);
  return session?.kind === "ws-connect" ? teamHostIntentFor(session, host) : null;
}

/**
 * The app's one team host directory. Settings and Code share its handles; connect and disconnect
 * also record the user's choice so a cold start restores only hosts the user left connected.
 */
export const teamHosts = {
  view: settings.view,
  workspace: settings.workspace,
  refresh: settings.refresh,
  connect: (registry: AtomRegistry.AtomRegistry, target: TeamHostTarget) => {
    const intent = sessionIntent(registry, target);
    if (intent !== null) updateIntents(registry, (intents) => withTeamHostIntent(intents, intent));
    return settings.connect(registry, target);
  },
  disconnect: (registry: AtomRegistry.AtomRegistry, handle: TeamHostConnection) => {
    const row = registry.get(settings.view)?.rows.find((candidate) => candidate.handle === handle);
    const intent = row ? sessionIntent(registry, row) : null;
    if (intent !== null) {
      updateIntents(registry, (intents) => withoutTeamHostIntent(intents, intent));
    }
    return settings.disconnect(registry, handle);
  },
};

const restoreInputAtom = Atom.make((get) => {
  const intents = get(intentsAtom);
  const session = get(managedRelaySessionAtom);
  if (intents === null || session?.kind !== "ws-connect") return null;
  const owned = intents.filter(
    (intent) =>
      intent.relayOrigin === session.registryOrigin && intent.accountId === session.accountId,
  );
  if (owned.length === 0) return null;
  // Reading the view lists the directory, so a signed-in account without intents costs nothing.
  const view = get(settings.view);
  return view ? { session, intents: owned, view } : null;
}).pipe(Atom.withLabel("mobile:team-host-restore"));

/** Reconnects saved team hosts whenever their WS Connect account restores or its session changes. */
export function installTeamHostRestore(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): () => void {
  let disposed = false;
  let attempted = { generation: -1, keys: new Set<string>() };
  enqueueStorage(async () => {
    const preferences = await loadPreferences().catch(() => null);
    if (registry.get(intentsAtom) === null) {
      registry.set(intentsAtom, preferences?.teamHostIntents ?? []);
    }
  });

  const restore = () => {
    const input = registry.get(restoreInputAtom);
    if (disposed || input === null) return;
    const { session, intents, view } = input;
    if (view.generation !== attempted.generation) {
      attempted = { generation: view.generation, keys: new Set() };
    }
    const plan = planTeamHostRestore({
      intents,
      session,
      status: view.status,
      rows: view.rows,
      attempted: attempted.keys,
    });
    if (plan.stale.length > 0) {
      updateIntents(registry, (saved) => withoutTeamHostIntents(saved, plan.stale));
    }
    for (const row of plan.connect) {
      attempted.keys.add(row.key);
      void settings.connect(registry, row.target);
    }
  };
  // Connecting writes the view this listener reads; run it after the current notification.
  const unsubscribe = registry.subscribe(restoreInputAtom, () => queueMicrotask(restore), {
    immediate: true,
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    // A cold start without network leaves the listing failed; retry it when the user returns.
    if (registry.get(restoreInputAtom)?.view.status === "failed") settings.refresh(registry);
  });
  return () => {
    disposed = true;
    unsubscribe();
    appState.remove();
  };
}
