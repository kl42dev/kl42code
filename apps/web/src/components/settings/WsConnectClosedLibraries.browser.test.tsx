import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { WsConnectClosedLibraries } from "./WsConnectClosedLibraries";

const expiresAt = "2099-09-15T00:00:00.000Z";
const library = {
  userId: "9be433f8-7e02-4559-8d3e-2a92614318d4",
  username: "river",
  closedAt: expiresAt,
  disposition: "kept",
};
const listPath = "/v1/ws-connect/admin/closed-libraries";
const destinations = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Alpha" },
  { id: "22222222-2222-4222-8222-222222222222", name: "Alpha" },
  { id: "33333333-3333-4333-8333-333333333333", name: "Alpha · ID 111111" },
] as const;

async function fixture() {
  const registry = AtomRegistry.make();
  const requests: string[] = [];
  let activeDestinations: ReadonlyArray<(typeof destinations)[number]> = destinations;
  const controller = createWsConnectSessionController({
    registry,
    origin: "https://relay.example.test",
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/capabilities"))
        return Response.json({ accountAdminV2: true, teamsV1: true });
      if (path.endsWith("/login")) {
        return Response.json({
          account: {
            userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
            username: "admin",
            role: "admin",
          },
          expiresAt,
          accessToken: "T".repeat(43),
        });
      }
      requests.push(path);
      if (path === listPath) return Response.json({ libraries: [library], nextCursor: null });
      if (path === `${listPath}/${library.userId}/packages`) {
        return Response.json({ packages: [], nextCursor: null });
      }
      if (path.endsWith("/teams")) {
        return Response.json({
          teams: activeDestinations.map((team) => ({
            ...team,
            role: "admin",
            archivedAt: null,
            legacyDefault: false,
          })),
        });
      }
      if (path === `${listPath}/${library.userId}/transfer/${destinations[0].id}/preview`) {
        return Response.json({
          library,
          visibility: {
            teamId: destinations[0].id,
            name: destinations[0].name,
            audience: "active_team_members",
            memberCount: 3,
          },
          revisions: [],
          projects: [],
          placementsToUnlink: [],
          confirmation: "C".repeat(43),
        });
      }
      if (path === `${listPath}/${library.userId}/delete-preview`) {
        return Response.json({
          library,
          revisions: 1,
          projects: 2,
          placementsToUnlink: 3,
          confirmation: "C".repeat(43),
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  await controller.discoverSettings();
  await controller.signIn({ username: "admin", password: "fixture" });
  return {
    requests,
    settings: registry.get(wsConnectSettingsSessionAtom)!,
    removeDestination: (id: string) => {
      activeDestinations = activeDestinations.filter((team) => team.id !== id);
    },
  };
}

it("shows the link count in a deletion preview without a placement list", async () => {
  const { settings } = await fixture();
  // This panel does not use route data.
  await using screen = await render(
    <WsConnectClosedLibraries settings={settings} teamsAvailable />,
    {
      router: false,
    },
  );
  await screen.getByRole("button", { name: "Show closed Libraries" }).click();
  await screen.getByRole("button", { name: "Review the Library of river" }).click();
  await screen.getByRole("button", { name: "Preview deletion" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Library" });
  await expect.element(dialog.getByText(/3 project links will be removed/)).toBeVisible();
  await expect.element(dialog.getByRole("list")).not.toBeInTheDocument();
});

it("records no inspection until the first explicit look and shows the notice only before it", async () => {
  const { requests, settings } = await fixture();
  // This panel does not use route data.
  await using screen = await render(
    <WsConnectClosedLibraries settings={settings} teamsAvailable />,
    {
      router: false,
    },
  );
  expect(requests).toEqual([]);
  await screen.rerender(<WsConnectClosedLibraries settings={settings} teamsAvailable />);
  window.dispatchEvent(new Event("focus"));
  expect(requests).toEqual([]);

  await screen.getByRole("button", { name: "Show closed Libraries" }).click();
  await screen.getByRole("button", { name: "Review the Library of river" }).click();
  const notice = screen.getByText(/access is recorded in the action record/);
  await expect.element(notice).toBeVisible();
  window.dispatchEvent(new Event("focus"));
  await screen.getByRole("button", { name: "Refresh closed Libraries" }).click();
  expect(requests).toEqual([listPath, listPath]);
  await expect.element(notice).toBeVisible();

  await screen.getByRole("button", { name: "Look at packages" }).click();
  expect(requests).toEqual([listPath, listPath, `${listPath}/${library.userId}/packages`]);
  await expect.element(notice).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Review the Library of river" }).click();
  await screen.getByRole("button", { name: "Review the Library of river" }).click();
  await expect.element(screen.getByRole("button", { name: "Look at packages" })).toBeVisible();
  expect(requests).toHaveLength(3);
  await expect.element(notice).not.toBeInTheDocument();
});

it("distinguishes the destination teams in the transfer picker and confirmation", async () => {
  const { requests, settings, removeDestination } = await fixture();
  // This panel does not use route data.
  await using screen = await render(
    <WsConnectClosedLibraries settings={settings} teamsAvailable />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Show closed Libraries" }).click();
  await screen.getByRole("button", { name: "Review the Library of river" }).click();
  await screen.getByRole("button", { name: "Choose a team to transfer to" }).click();
  const first = screen
    .getByRole("listitem")
    .filter({ hasText: /^Alpha · ID 111111Preview transfer$/u });
  await expect.element(first).toBeVisible();
  await expect
    .element(screen.getByRole("listitem").filter({ hasText: "Alpha · ID 222222" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("listitem").filter({ hasText: "Alpha · ID 111111 · ID 333333" }))
    .toBeVisible();
  await first.getByRole("button", { name: "Preview transfer" }).click();
  const dialog = page.getByRole("dialog", { name: "Transfer Library" });
  await expect.element(dialog.getByText(/Alpha · ID 111111’s 3 active members/u)).toBeVisible();
  expect(requests.at(-1)).toBe(
    `${listPath}/${library.userId}/transfer/${destinations[0].id}/preview`,
  );

  const transfer = dialog.getByRole("button", { name: "Transfer Library" });
  await expect.element(transfer).toBeEnabled();
  await act(async () => {
    removeDestination(destinations[0].id);
    await settings.listMyTeams(true);
  });
  await expect.element(transfer).toBeDisabled();
});
