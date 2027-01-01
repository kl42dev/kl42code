import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { connectEnvironments } from "./personalHosts";
import { installTeamHostIntentMigration } from "./teamHosts";

const intent = (enrollmentId: string, accountId = "user") => ({
  relayOrigin: "https://relay.example.test",
  accountId,
  teamId: "team",
  enrollmentId,
  approvalId: "approval",
});
const mocks = vi.hoisted(() => ({
  connected: [] as string[],
  saved: Promise.withResolvers<object>(),
}));

vi.mock("../persistence/imperative", () => ({
  loadPreferences: async () => ({
    teamHostIntents: [
      intent("shared"),
      intent("not-saved"),
      intent("approved-again"),
      intent("no-longer-shared"),
      intent("shared", "someone-else"),
    ],
  }),
  updatePreferences: async (change: (current: object) => object) => mocks.saved.resolve(change({})),
}));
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
vi.mock("./personalHosts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    connectEnvironments: {
      shares: Atom.make(null).pipe(Atom.keepAlive),
      addShare: async (_registry: object, { enrollmentId }: { enrollmentId: string }) => {
        mocks.connected.push(enrollmentId);
        return enrollmentId !== "not-saved";
      },
    },
  };
});

it("turns this account's saved choices into environments once the servers are listed", async () => {
  const registry = AtomRegistry.make();
  const dispose = installTeamHostIntentMigration(registry);
  const share = (enrollmentId: string, approvalId = "approval") => ({
    teamId: "team",
    enrollmentId,
    approvalId,
  });
  registry.set(connectEnvironments.shares as never, {
    status: "ready",
    relayOrigin: "https://relay.example.test",
    accountId: "user",
    targets: [
      share("shared"),
      share("not-saved"),
      share("approved-again", "approval-2"),
      share("never-chosen"),
    ],
  });
  expect(await mocks.saved.promise).toEqual({
    teamHostIntents: [intent("shared", "someone-else"), intent("not-saved")],
  });
  expect(mocks.connected).toEqual(["shared", "not-saved"]);
  dispose();
  registry.dispose();
});
