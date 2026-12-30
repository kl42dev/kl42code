import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { installTeamHostRestore, teamHosts } from "./teamHosts";

const storage = vi.hoisted(() => ({
  firstWrite: Promise.withResolvers<ReadonlyArray<object>>(),
  release: Promise.withResolvers<void>(),
  secondWrite: Promise.withResolvers<void>(),
  saved: [] as Array<ReadonlyArray<object>>,
  connect: vi.fn(),
  /** What a listing that arrives while a host connects returns for it. */
  relisted: (target: object): object => target,
}));

vi.mock("../persistence/imperative", () => ({
  loadPreferences: async () => ({}),
  updatePreferences: async (change: (current: object) => object) => {
    const next = change({});
    if (
      "teamHostIntents" in next &&
      Array.isArray(next.teamHostIntents) &&
      next.teamHostIntents.length > 0
    ) {
      // The first save finishes only after the user has disconnected.
      storage.saved.push(next.teamHostIntents);
      storage.firstWrite.resolve(next.teamHostIntents);
      await storage.release.promise;
    } else {
      storage.secondWrite.resolve();
    }
    return next;
  },
}));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("./runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("@t3tools/client-runtime/relay", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    managedRelaySessionAtom: Atom.make({
      kind: "ws-connect",
      registryOrigin: "https://relay.example.test",
      accountId: "user",
    }),
  };
});
vi.mock("@t3tools/client-runtime/relay/team-host-settings", async () => {
  const { Atom } = await import("effect/reactivity");
  type Connect = (registry: AtomRegistry.AtomRegistry, target: object) => Promise<void>;
  const target = { teamId: "team", enrollmentId: "host", approvalId: "approval" };
  const directory = (handle?: object, listed: object = target) => ({
    generation: 1,
    status: "ready",
    rows: [
      {
        ...listed,
        target: listed,
        key: "team/host",
        handle,
        open: Boolean(handle),
        phase: handle ? "connected" : "available",
      },
    ],
  });
  const view = Atom.make(directory()).pipe(Atom.keepAlive);
  return {
    createTeamHostSettings: () => ({
      view,
      connect: (registry: AtomRegistry.AtomRegistry) => {
        storage.connect();
        registry.set(view, directory({}, storage.relisted(target)));
      },
      connectAll: (registry: AtomRegistry.AtomRegistry, connect: Connect) =>
        connect(registry, target),
      disconnect: (registry: AtomRegistry.AtomRegistry) => registry.set(view, directory()),
    }),
  };
});

it("does not restore a choice from a slow save after an explicit disconnect", async () => {
  const registry = AtomRegistry.make();
  const dispose = installTeamHostRestore(registry);
  try {
    const row = () => registry.get(teamHosts.view)!.rows[0]!;
    await teamHosts.connect(registry, row().target);
    await storage.firstWrite.promise;
    await teamHosts.disconnect(registry, row().handle!);
    storage.release.resolve();
    await storage.secondWrite.promise;
    expect(storage.connect).toHaveBeenCalledTimes(1);
    expect(row().handle).toBeUndefined();
  } finally {
    dispose();
    registry.dispose();
  }
});

const SAVED_CHOICE = { accountId: "user", teamId: "team", enrollmentId: "host" };
it.each([
  { listing: "unchanged", change: {}, saved: [[SAVED_CHOICE]] },
  { listing: "with another approval", change: { approvalId: "approval-2" }, saved: [] },
])(
  "saves the choice for the servers that connecting all opens, listed again $listing",
  async ({ change, saved }) => {
    storage.saved.length = 0;
    storage.secondWrite = Promise.withResolvers();
    storage.relisted = (target) => ({ ...target, ...change });
    const registry = AtomRegistry.make();
    await teamHosts.connectAll(registry);
    // Saves are queued, so the one for this disconnect ends after any that connecting made.
    await teamHosts.disconnect(registry, registry.get(teamHosts.view)!.rows[0]!.handle!);
    await storage.secondWrite.promise;
    expect(storage.saved).toMatchObject(saved);
    registry.dispose();
  },
);
