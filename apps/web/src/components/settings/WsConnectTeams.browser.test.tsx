import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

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
const upgradeNote = "Upgrade this relay to add team members from this app.";

async function fixture(
  handle: (url: URL, method: string | undefined) => Response,
  role: "member" | "admin" = "member",
  addMembersAvailable = false,
) {
  const registry = AtomRegistry.make();
  const controller = createWsConnectSessionController({
    registry,
    origin: "https://relay.example.test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/capabilities")) {
        return Response.json({
          accountAdminV2: true,
          teamsV1: true,
          auditV1: true,
          ...(addMembersAvailable && { teamMemberAddOnlyV1: true }),
        });
      }
      if (url.pathname.endsWith("/login")) {
        return Response.json({
          account: { ...account, role },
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
      addMembersAvailable={false}
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Manage roster" }).click();
  await screen.getByRole("button", { name: "Load roster" }).click();
  const enabled = screen.getByRole("listitem").filter({ hasText: "rowan · Team administrator" });
  const paused = screen.getByRole("listitem").filter({ hasText: "paused · Team administrator" });
  expect(screen.getByRole("button", { name: "Add member" }).query()).toBeNull();
  await expect.element(screen.getByText(upgradeNote, { exact: true })).toBeVisible();
  for (const name of ["Make member", "Remove member"]) {
    const control = enabled.getByRole("button", { name });
    await expect.element(control).toBeDisabled();
    await expect.element(control).toHaveAccessibleDescription(/needs an enabled administrator/);
    await expect.element(paused.getByRole("button", { name })).toBeEnabled();
  }
});

it("distinguishes same-name teams and their roster headings", async () => {
  const settings = await fixture(({ pathname }) => {
    if (pathname === teamsPath) {
      return Response.json({
        teams: [
          { ...team, role: "admin" },
          { ...team, id: "501b2509-bfdf-4a10-9634-3e897bc324f2", role: "admin" },
          {
            ...team,
            id: "601b2509-bfdf-4a10-9634-3e897bc324f3",
            name: "Research · ID 401b25",
            role: "admin",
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
      addMembersAvailable={false}
      auditAvailable
    />,
    { router: false },
  );
  const first = screen
    .getByRole("listitem")
    .filter({ hasText: /^Research · ID 401b25 · Team administrator/u });
  await expect.element(first).toBeVisible();
  await expect
    .element(screen.getByRole("listitem").filter({ hasText: "Research · ID 501b25" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("listitem").filter({ hasText: "Research · ID 401b25 · ID 601b25" }))
    .toBeVisible();
  await first.getByRole("button", { name: "Manage roster" }).click();
  await expect
    .element(screen.getByRole("heading", { name: /Research · ID 401b25.* roster/u }))
    .toBeVisible();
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
      addMembersAvailable={false}
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Manage roster" }).click();
  await screen.getByRole("button", { name: refusal.action }).click();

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
      addMembersAvailable={false}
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

const rory = { userId: "5ab185c5-65ed-4b2e-af0f-827603e0703d", username: "rory", enabled: true };

it("shows the name of an added member at the top of a roster longer than one page", async () => {
  const members = [
    { ...account, role: "admin", enabled: true },
    ...Array.from({ length: 21 }, (_, index) => ({
      userId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      username: `member-${index}`,
      role: "member",
      enabled: true,
    })),
  ];
  const settings = await fixture(
    ({ pathname }, method) => {
      if (pathname === teamsPath) return Response.json({ teams: [{ ...team, role: "admin" }] });
      if (pathname === `${teamsPath}/${team.id}/members`) return Response.json({ members });
      if (method === "PUT" && pathname === `${teamsPath}/${team.id}/members/${rory.userId}`) {
        return Response.json({ member: { ...rory, role: "member" } });
      }
      return new Response(null, { status: 404 });
    },
    "member",
    true,
  );
  // The teams panel does not use route data.
  await using screen = await render(
    <WsConnectTeams
      settings={settings}
      userId={account.userId}
      installationAdmin={false}
      addMembersAvailable
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Manage roster" }).click();
  await screen.getByRole("button", { name: "Load roster" }).click();
  await expect.element(screen.getByRole("button", { name: "Load more" })).toBeVisible();
  expect(screen.getByText(upgradeNote, { exact: true }).query()).toBeNull();
  await screen.getByRole("button", { name: "Add member" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Account ID" }).fill(rory.userId);
  await dialog.getByRole("button", { name: "Add member" }).click();
  await expect.element(dialog).not.toBeInTheDocument();

  expect(screen.getByRole("status").query()?.textContent).toBe("Added rory to Research.");
  const added = screen.getByRole("listitem").filter({ hasText: "rory · Member" }).element();
  expect(added.parentElement?.firstElementChild).toBe(added);
  await expect.element(screen.getByRole("button", { name: "Load more" })).toBeVisible();
});

it("shows the appointed administrator on the team row without requiring roster access", async () => {
  const settings = await fixture(({ pathname }, method) => {
    if (pathname === teamsPath) return Response.json({ teams: [] });
    if (pathname === "/v1/ws-connect/admin/teams") return Response.json({ teams: [team] });
    if (method === "PUT" && pathname === `${teamsPath}/${team.id}/members/${rory.userId}`) {
      return Response.json({ member: { ...rory, role: "admin" } });
    }
    return new Response(null, { status: 404 });
  }, "admin");
  // The teams panel does not use route data.
  await using screen = await render(
    <WsConnectTeams
      settings={settings}
      userId={account.userId}
      installationAdmin
      addMembersAvailable={false}
      auditAvailable
    />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Load installation teams" }).click();
  expect(screen.getByText(upgradeNote, { exact: true }).query()).toBeNull();
  await screen.getByRole("button", { name: "Appoint team administrator" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Account ID" }).fill(rory.userId);
  await dialog.getByRole("button", { name: "Appoint team administrator" }).click();
  await expect.element(dialog).not.toBeInTheDocument();

  expect(screen.getByRole("status").query()?.textContent).toBe("Added rory to Research.");
  await expect
    .element(screen.getByText("rory · Team administrator", { exact: true }))
    .toBeVisible();
});
