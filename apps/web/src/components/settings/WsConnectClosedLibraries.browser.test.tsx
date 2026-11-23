import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { WsConnectClosedLibraries } from "./WsConnectClosedLibraries";

const expiresAt = "2099-09-15T00:00:00.000Z";
const library = {
  userId: "9be433f8-7e02-4559-8d3e-2a92614318d4",
  username: "river",
  closedAt: expiresAt,
  disposition: "kept",
};
const listPath = "/v1/ws-connect/admin/closed-libraries";

async function fixture() {
  const registry = AtomRegistry.make();
  const requests: string[] = [];
  const controller = createWsConnectSessionController({
    registry,
    origin: "https://relay.example.test",
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/capabilities")) return Response.json({ accountAdminV2: true });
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
  return { requests, settings: registry.get(wsConnectSettingsSessionAtom)! };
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
