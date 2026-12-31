import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { installTeamHostIntentMigration, teamHosts } from "./teamHosts";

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
vi.mock("./runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../state/presentation", () => ({ environmentPresentations: {} }));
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
  return {
    createTeamHostSettings: () => ({
      view: Atom.make({ status: "loading", listing: null, rows: [] } as object).pipe(
        Atom.keepAlive,
      ),
      connect: async (_registry: object, key: string) => {
        mocks.connected.push(key);
        return key !== "not-saved";
      },
    }),
  };
});

it("turns this account's saved choices into environments once the servers are listed", async () => {
  const registry = AtomRegistry.make();
  const dispose = installTeamHostIntentMigration(registry);
  const row = (enrollmentId: string, approvalId = "approval") => ({
    key: enrollmentId,
    target: { teamId: "team", enrollmentId, approvalId },
  });
  registry.set(teamHosts.view as never, {
    status: "ready",
    listing: { accountId: "user" },
    rows: [
      row("shared"),
      row("not-saved"),
      row("approved-again", "approval-2"),
      row("never-chosen"),
    ],
  });
  expect(await mocks.saved.promise).toEqual({
    teamHostIntents: [intent("shared", "someone-else"), intent("not-saved")],
  });
  expect(mocks.connected).toEqual(["shared", "not-saved"]);
  dispose();
  registry.dispose();
});
