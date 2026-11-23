import { createWsConnectSessionController } from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { WsConnectActivation } from "./WsConnectActivation";

it("returns to an empty code field when the relay rejects the activation ticket", async () => {
  const controller = createWsConnectSessionController({
    registry: AtomRegistry.make(),
    origin: "https://relay.example.test",
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/capabilities")) return Response.json({ accountAdminV2: true });
      if (path.endsWith("/activation/redeem")) {
        return Response.json({
          purpose: "activate",
          ticket: "T".repeat(43),
          expiresAt: "2099-09-15T00:00:00.000Z",
        });
      }
      if (path.endsWith("/activation/complete")) {
        return Response.json({ code: "invalid_activation_ticket" }, { status: 401 });
      }
      return new Response(null, { status: 404 });
    },
  });
  await controller.discoverSettings();
  // The activation sheet does not use route data.
  await using screen = await render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="Web browser" />,
    { router: false },
  );
  await screen.getByRole("button", { name: "Use an invitation code" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabelText("Invitation code").fill("C".repeat(43));
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByLabelText("New password").fill("fixture-password");
  await dialog.getByRole("button", { name: "Save password and sign in" }).click();

  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent(
      "This code could not be used. Check it or ask your administrator for a new one.",
    );
  expect(dialog.getByRole("heading", { name: "Use an invitation code" }).query()).not.toBeNull();
  await expect.element(dialog.getByLabelText("Invitation code")).toHaveValue("");
  await expect.element(dialog.getByLabelText("New password")).not.toBeInTheDocument();
});
