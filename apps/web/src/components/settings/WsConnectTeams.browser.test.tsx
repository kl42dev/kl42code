import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { WsConnectTeams } from "./WsConnectTeams";

const account = {
  userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
  username: "rowan",
  role: "member",
};
const team = {
  id: "401b2509-bfdf-4a10-9634-3e897bc324f1",
  name: "Research",
  archivedAt: null,
  legacyDefault: false,
};
const teamsPath = "/v1/ws-connect/teams";

async function fixture(handle: (url: URL, method: string | undefined) => Response) {
  const registry = AtomRegistry.make();
  const controller = createWsConnectSessionController({
    registry,
    origin: "https://relay.example.test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/capabilities")) {
        return Response.json({ accountAdminV2: true, teamsV1: true, auditV1: true });
      }
      if (url.pathname.endsWith("/login")) {
        return Response.json({
          account,
          expiresAt: "2099-09-15T00:00:00.000Z",
          accessToken: "T".repeat(43),
        });
      }
      return handle(url, init?.method);
    },
  });
  await controller.discoverSettings();
  await controller.signIn({ username: account.username, password: "fixture" });
  return registry.get(wsConnectSettingsSessionAtom)!;
}

it("protects the last enabled team administrator and leaves disabled administrators editable", async () => {
  const settings = await fixture(({ pathname }) => {
    if (pathname === teamsPath) return Response.json({ teams: [{ ...team, role: "admin" }] });
    if (pathname === `${teamsPath}/${team.id}/members`) {
      return Response.json({
        members: [
          { ...account, role: "admin", enabled: true },
          {
            userId: "01dd9abf-57e0-4e77-aef8-77cceda7ccb6",
            username: "paused",
            role: "admin",
            enabled: false,
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });
  // The teams panel does not use route data.
  await using screen = await render(
    <WsConnectTeams
      settings={settings}
      userId={account.userId}
      installationAdmin={false}
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Manage roster" }).click();
  await screen.getByRole("button", { name: "Load roster" }).click();
  const enabled = screen.getByRole("listitem").filter({ hasText: "rowan · Team administrator" });
  const paused = screen.getByRole("listitem").filter({ hasText: "paused · Team administrator" });
  for (const name of ["Make member", "Remove member"]) {
    const control = enabled.getByRole("button", { name });
    await expect.element(control).toBeDisabled();
    await expect.element(control).toHaveAccessibleDescription(/needs an enabled administrator/);
    await expect.element(paused.getByRole("button", { name })).toBeEnabled();
  }
});

it.each([
  { action: "Load roster", route: "members", code: "team_admin_required", status: 403 },
  { action: "Show action record", route: "audit", code: "team_not_found", status: 404 },
])("withdraws team controls and refreshes roles once after $action is refused", async (refusal) => {
  const requests: string[] = [];
  const otherTeam = { ...team, id: "501b2509-bfdf-4a10-9634-3e897bc324f2", name: "Support" };
  const settings = await fixture(({ pathname }) => {
    requests.push(pathname);
    if (pathname === teamsPath) {
      return Response.json({
        teams: [
          { ...team, role: requests.length === 1 ? "admin" : "member" },
          { ...otherTeam, role: "member" },
        ],
      });
    }
    if (pathname === `${teamsPath}/${team.id}/${refusal.route}`) {
      return Response.json({ code: refusal.code }, { status: refusal.status });
    }
    return new Response(null, { status: 404 });
  });
  // The teams panel does not use route data.
  await using screen = await render(
    <WsConnectTeams
      settings={settings}
      userId={account.userId}
      installationAdmin={false}
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Manage roster" }).click();
  await screen.getByRole("button", { name: refusal.action }).click();

  await expect.element(screen.getByRole("status")).toHaveTextContent("Your access changed.");
  await expect.element(screen.getByText("Research", { exact: true })).toBeVisible();
  for (const name of [
    "Hide roster",
    "Manage roster",
    "Rename",
    "Load roster",
    "Show action record",
  ]) {
    expect(screen.getByRole("button", { name }).query()).toBeNull();
  }
  expect(requests).toEqual([teamsPath, `${teamsPath}/${team.id}/${refusal.route}`, teamsPath]);
});

it("drops a rejected action-record cursor so the next refresh starts from the first page", async () => {
  const cursors: Array<string | null> = [];
  const settings = await fixture(({ pathname, searchParams }) => {
    if (pathname === teamsPath) return Response.json({ teams: [{ ...team, role: "admin" }] });
    if (pathname === `${teamsPath}/${team.id}/audit`) {
      const cursor = searchParams.get("cursor");
      cursors.push(cursor);
      if (cursor) return Response.json({ code: "invalid_input" }, { status: 400 });
      return Response.json({ events: [], nextCursor: cursors.length === 1 ? "old-cursor" : null });
    }
    return new Response(null, { status: 404 });
  });
  // The teams panel does not use route data.
  await using screen = await render(
    <WsConnectTeams
      settings={settings}
      userId={account.userId}
      installationAdmin={false}
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Manage roster" }).click();
  await screen.getByRole("button", { name: "Show action record" }).click();
  const more = screen.getByRole("button", { name: "Load more" });
  await more.click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(more.query()).toBeNull();
  await screen.getByRole("button", { name: "Refresh action record" }).click();
  await expect.element(screen.getByText("No actions match these filters.")).toBeVisible();
  expect(cursors).toEqual([null, "old-cursor", null]);
});
