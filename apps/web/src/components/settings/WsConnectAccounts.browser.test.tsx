import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { WsConnectAccounts } from "./WsConnectAccounts";

const admin = {
  userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
  username: "admin",
  role: "admin",
  enabled: true,
};
const member = {
  userId: "9be433f8-7e02-4559-8d3e-2a92614318d4",
  username: "river",
  role: "member",
  enabled: true,
};
const inactiveAdmin = {
  userId: "015b9d87-f2b3-4abc-b1ed-b9bebe5603ad",
  username: "paused",
  role: "admin",
  enabled: false,
};
const expiry = "2099-09-15T00:00:00.000Z";
const fixtureCode = "C".repeat(43);

async function fixture() {
  const registry = AtomRegistry.make();
  const closeAccount = vi.fn();
  const invitation = {
    invitationId: "71da8f62-7c3e-47e4-8ef2-37a37dbc7f48",
    userId: "e42a5bf7-f6ad-4f7a-b1f0-7af4d712bc7b",
    username: "sam",
    purpose: "activate",
    expiresAt: expiry,
    redeemedAt: null,
    ticketExpiresAt: null,
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/capabilities")) return Response.json({ accountAdminV2: true });
    if (path.endsWith("/login"))
      return Response.json({ account: admin, expiresAt: expiry, accessToken: "T".repeat(43) });
    if (path.endsWith("/users")) return Response.json({ users: [admin, member, inactiveAdmin] });
    if (path.endsWith("/invitations") && init?.method === "POST") {
      return Response.json({ invitation, code: fixtureCode }, { status: 201 });
    }
    if (path.endsWith("/invitations")) return Response.json({ invitations: [], pendingUsers: [] });
    if (init?.method === "DELETE" && path.endsWith(`/users/${member.userId}`)) {
      closeAccount();
      return Response.json({
        account: {
          userId: member.userId,
          username: member.username,
          closedAt: expiry,
          libraryDisposition: "kept",
        },
      });
    }
    return new Response(null, { status: 404 });
  };
  const controller = createWsConnectSessionController({
    registry,
    origin: "https://relay.example.test",
    fetch,
  });
  await controller.discoverSettings();
  await controller.signIn({ username: "admin", password: "test-password" });
  return { settings: registry.get(wsConnectSettingsSessionAtom)!, closeAccount };
}

it("shows an issued code once, copies it explicitly, and returns focus after closing", async () => {
  const { settings } = await fixture();
  // The settings panel does not use route data.
  await using screen = await render(<WsConnectAccounts settings={settings} />, { router: false });
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const invite = screen.getByRole("button", { name: "Invite someone" });
  await invite.click();
  await page.getByRole("textbox", { name: "Username" }).fill("sam");
  await page.getByRole("button", { name: "Issue code" }).click();
  await expect.element(page.getByText(fixtureCode)).toBeVisible();
  expect(copy).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Copy code" }).click();
  expect(copy.mock.calls).toEqual([[fixtureCode]]);
  await page.getByRole("button", { name: "Done" }).click();
  await expect.element(page.getByText(fixtureCode)).not.toBeInTheDocument();
  await expect.element(invite).toHaveFocus();
  await invite.click();
  await expect.element(page.getByText(fixtureCode)).not.toBeInTheDocument();
});

it("explains closure before writing and keeps the last administrator protected", async () => {
  const { settings, closeAccount } = await fixture();
  // The settings panel does not use route data.
  await using screen = await render(<WsConnectAccounts settings={settings} />, { router: false });
  await screen.getByRole("button", { name: "Load accounts" }).click();
  const lastAdmin = screen
    .getByRole("listitem")
    .filter({ hasText: "admin · Installation administrator" })
    .getByRole("button", { name: "Close account for admin" });
  const river = screen.getByRole("listitem").filter({ hasText: "river" });
  await expect.element(river.getByRole("button", { name: "Disable river" })).toBeEnabled();
  await expect.element(river.getByRole("button", { name: "Rename river" })).toBeEnabled();
  const closeMember = river.getByRole("button", { name: "Close account for river" });
  await expect.element(lastAdmin).toBeDisabled();
  await expect
    .element(lastAdmin)
    .toHaveAccessibleDescription(/at least one enabled installation administrator/i);
  const inactive = screen.getByRole("listitem").filter({ hasText: "paused" });
  await expect
    .element(inactive.getByRole("button", { name: "Remove administrator role" }))
    .toBeEnabled();
  await closeMember.click();
  const dialog = page.getByRole("alertdialog");
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(/no longer sign in.*reserved.*Private Library.*cannot be undone/i);
  expect(closeAccount).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(closeMember).toHaveFocus();
  await closeMember.click();
  await dialog.getByRole("button", { name: "Close account" }).click();
  expect(closeAccount).toHaveBeenCalledOnce();
});
