import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  createTeamHostAdminScope,
  readTeamHostAdminSession,
  readTeamHostScopeSession,
} from "./teamHostAdminScope.ts";
import { wsConnectAccountAtom } from "./wsConnectSession.ts";

function setup() {
  const registry = AtomRegistry.make();
  const session = {
    kind: "ws-connect",
    accountId: "63025c47-fb1b-4d38-b525-ae0c6e102b51",
    readAccessToken: () => Effect.succeed("relay-session"),
    onUnauthorized: vi.fn(),
  } satisfies ManagedRelaySession;
  const setAccount = (role: "admin" | "member", userId = session.accountId) => {
    registry.set(wsConnectAccountAtom, {
      ...registry.get(wsConnectAccountAtom),
      account: { userId, username: "alice", role },
    });
  };
  registry.set(managedRelaySessionAtom, session);
  setAccount("admin");
  return { registry, session, setAccount };
}

describe("team host admin scope", () => {
  it("requires an admin snapshot for the exact self-hosted session before sending a request", async () => {
    const { registry, session, setAccount } = setup();
    const request = vi.fn(async () => "enrollments");
    const scope = createTeamHostAdminScope(registry, session);

    setAccount("member");
    expect(readTeamHostAdminSession(registry)).toBeNull();
    await expect(scope.relay(request)).rejects.toMatchObject({ reason: "scopeChanged" });
    setAccount("admin", "05d75480-b16d-423c-b394-bb8b09a76e40");
    expect(readTeamHostAdminSession(registry)).toBeNull();
    await expect(scope.relay(request)).rejects.toMatchObject({ reason: "scopeChanged" });
    expect(request).not.toHaveBeenCalled();

    setAccount("admin");
    expect(readTeamHostAdminSession(registry)).toBe(session);
    await expect(scope.relay(request)).resolves.toBe("enrollments");
    expect(request).toHaveBeenCalledWith({ authorization: "Bearer relay-session" });
  });

  it.each(["same account replacement", "different account", "host reconnection"])(
    "discards an acceptance and refuses its completion after %s",
    async (change) => {
      const { registry, session, setAccount } = setup();
      let hostGeneration = 1;
      const scope = createTeamHostAdminScope(registry, session, () => hostGeneration === 1);
      const acceptance = Promise.withResolvers<string>();
      const pending = scope.run(() => acceptance.promise);

      if (change === "host reconnection") {
        hostGeneration += 1;
      } else if (change === "different account") {
        const accountId = "05d75480-b16d-423c-b394-bb8b09a76e40";
        registry.set(managedRelaySessionAtom, { ...session, accountId });
        setAccount("admin", accountId);
      } else {
        registry.set(managedRelaySessionAtom, { ...session });
      }
      acceptance.resolve("old host proof");
      await expect(pending).rejects.toMatchObject({ reason: "scopeChanged" });

      const complete = vi.fn(async () => "active");
      await expect(scope.relay(complete)).rejects.toMatchObject({ reason: "scopeChanged" });
      expect(complete).not.toHaveBeenCalled();
    },
  );

  it("allows a signed-in member on a non-installation scope and still rejects session replacement", async () => {
    const { registry, session, setAccount } = setup();
    setAccount("member");
    expect(readTeamHostAdminSession(registry)).toBeNull();
    expect(readTeamHostScopeSession(registry)?.session).toBe(session);
    const scope = createTeamHostAdminScope(registry, session, () => true, {
      requireInstallationAdmin: false,
    });
    await expect(scope.relay(async () => "team-links")).resolves.toBe("team-links");

    registry.set(managedRelaySessionAtom, { ...session });
    await expect(scope.relay(async () => "stale")).rejects.toMatchObject({
      reason: "scopeChanged",
    });
  });
});
