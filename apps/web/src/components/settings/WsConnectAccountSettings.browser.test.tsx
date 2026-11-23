import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { wsConnectController } from "../../cloud/wsConnect";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { WsConnectAccountSettings } from "./WsConnectAccountSettings";

vi.mock("../../cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cloud/publicConfig")>()),
  isWsConnectAvailable: () => true,
}));

const origin = "https://relay.example.test";
const teamId = "11111111-1111-4111-8111-111111111111";
const root = "/v1/ws-connect";

it.each([
  { label: "ordinary member", account: "member", team: "member", management: false },
  { label: "team administrator", account: "member", team: "admin", management: true },
  { label: "installation administrator", account: "admin", team: "admin", management: true },
])("discovers capabilities and teams once for an $label opening settings", async (role) => {
  const counts = { capabilities: 0, teams: 0 };
  const expiresAt = "2099-09-15T00:00:00.000Z";
  const account = {
    userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
    username: "fixture",
    role: role.account,
  };
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input), location.origin);
    if (url.origin !== origin) return new Response(null, { status: 404 });
    switch (url.pathname) {
      case `${root}/auth/login`:
        return Response.json({ accessToken: "T".repeat(43), expiresAt, account });
      case `${root}/admin/users`:
        return Response.json({ code: "admin_required" }, { status: 403 });
      case `${root}/auth/session`:
        return Response.json({ account: { ...account, role: "member" }, expiresAt });
      case `${root}/capabilities`:
        counts.capabilities += 1;
        return Response.json({ accountAdminV2: true, teamsV1: true, teamHostLinksV1: true });
      case `${root}/teams`:
        counts.teams += 1;
        return Response.json({
          teams: [
            { id: teamId, name: "Alpha", role: role.team, archivedAt: null, legacyDefault: false },
          ],
        });
      case `${root}/teams/${teamId}/hosts`:
        return Response.json({ teamId, hosts: [] });
      case `${root}/teams/${teamId}/members`:
        return Response.json({ members: [] });
      case `${root}/teams/${teamId}/hosts/enrollments`:
        return Response.json({ teamId, enrollments: [] });
      case `${root}/admin/hosts`:
        return Response.json({ hosts: [], nextCursor: null });
      case `${root}/auth/logout`:
        return new Response(null, { status: 204 });
      default:
        return new Response(null, { status: 404 });
    }
  });
  await wsConnectController.setOrigin(origin);
  await wsConnectController.signIn({ username: "fixture", password: "fixture" });
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <WsConnectAccountSettings />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByText("No team servers are assigned to this account."))
      .toBeVisible();
    if (role.management) {
      await expect
        .element(screen.getByRole("heading", { name: "Manage team servers" }))
        .toBeVisible();
    } else {
      expect(screen.getByRole("heading", { name: "Manage team servers" }).query()).toBeNull();
    }
    expect(counts, role.label).toEqual({ capabilities: 1, teams: 1 });
    if (role.account === "admin") {
      const installationHosts = screen.getByRole("heading", {
        name: "Team servers in this installation",
      });
      await screen.getByRole("button", { name: "Load team server settings" }).click();
      await expect.element(installationHosts).toBeVisible();
      await screen.getByRole("button", { name: "Load accounts" }).click();
      const notice = screen.getByText("Your access changed.");
      await expect.element(notice).toBeVisible();
      const passwordAction = screen.getByRole("button", { name: "Change password" });
      expect(
        notice.element().compareDocumentPosition(passwordAction.element()) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(installationHosts.query()).toBeNull();
      await expect
        .element(screen.getByRole("heading", { name: "Manage team servers" }))
        .toBeVisible();
      // The refreshed session remounts the keyed panels; none may be left behind.
      expect(screen.getByRole("heading", { name: "Sessions" }).elements()).toHaveLength(1);
    }
  } finally {
    await wsConnectController.signOut();
    await wsConnectController.setOrigin(null);
  }
});
