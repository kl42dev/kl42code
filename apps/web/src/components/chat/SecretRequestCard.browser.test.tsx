import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import { sessionHasScope, type ClientScope } from "@t3tools/client-runtime/state/session";
import { AuthStandardClientScopes, EnvironmentId, type AuthSessionState } from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ session: null as unknown }));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (_environmentId: EnvironmentId | null, scope: ClientScope) =>
    sessionHasScope(AsyncResult.success(state.session as AuthSessionState), scope),
}));

import { render } from "../../../test/render";
import { SecretRequestCard } from "./SecretRequestCard";

const item = {
  type: "secret_request",
  label: "Deploy token",
  reason: "Needed to publish the site. Get one at https://example.com/tokens",
  secretStatus: "pending",
} as SecretRequestItem;

it.each([
  { access: "own access", permissions: AuthStandardClientScopes, asks: true },
  { access: "a Viewer share", profile: "viewer" as const, asks: false },
  { access: "a Trusted Operator share", profile: "trusted-operator" as const, asks: false },
])("asks for the secret only where the host takes the answer: $access", async (row) => {
  state.session = {
    authenticated: true,
    permissions: row.profile ? TEAM_HOST_PERMISSIONS[row.profile] : row.permissions,
    ...(row.profile && { teamHost: { profile: row.profile } }),
  };
  await using screen = await render(
    <SecretRequestCard environmentId={EnvironmentId.make("env")} item={item} visibility="local" />,
  );

  await expect.element(screen.getByText("Deploy token")).toBeInTheDocument();
  await expect.element(screen.getByText(/Needed to publish the site/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("input, button, a").length > 0).toBe(row.asks);
});
