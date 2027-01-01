import { TeamHostConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SavedBackendListRow } from "./SavedEnvironmentRows";

it("offers a member with full access nothing that changes how the environment is saved", async () => {
  const environmentId = EnvironmentId.make("shared");
  const target = new TeamHostConnectionTarget({
    environmentId,
    label: "build",
    origin: "https://build.example.test",
    relayOrigin: "https://relay.example.test",
    accountId: "account",
    teamId: "team",
    teamName: "Design",
    enrollmentId: "enrollment",
    approvalId: null,
    grantId: "grant",
    profile: "full-access",
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SavedBackendListRow
        environment={{
          environmentId,
          label: "build",
          displayUrl: null,
          relayManaged: false,
          entry: { target, profile: Option.none(), enabled: true },
          connection: { phase: "connected", error: null, traceId: null },
          serverConfig: null,
          refusedRouteIds: [],
        }}
        removingEnvironmentId={null}
        onSetEnabled={() => {}}
        onRemove={() => {}}
        onAddRoute={() => {}}
      />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByText(/Shared by Design/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Routes" }).query()).toBeNull();
  await screen.getByRole("button", { name: "More actions for build" }).click();
  await expect.element(screen.getByRole("menuitem", { name: /Remove/ })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Routes" }).query()).toBeNull();
});
