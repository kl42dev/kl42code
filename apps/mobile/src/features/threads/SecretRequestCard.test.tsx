import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import { sessionHasScope, type ClientScope } from "@t3tools/client-runtime/state/session";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  type AuthSessionState,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, state } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  state: { session: null as unknown },
}));

vi.mock("react-native", () => ({ View: Slot }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot, AppTextInput: () => <input /> }));
vi.mock("../../components/ui/SecretTextInput", () => ({ SecretTextInput: () => <input /> }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("../../components/ui/Chip", () => ({ Chip: () => <button /> }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/server", () => ({ serverEnvironment: { configValueAtom: () => null } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_environmentId: EnvironmentId, scope: ClientScope) =>
    sessionHasScope(AsyncResult.success(state.session as AuthSessionState), scope),
}));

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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.session = {
    authenticated: true,
    permissions: row.profile ? TEAM_HOST_PERMISSIONS[row.profile] : row.permissions,
    ...(row.profile && { teamHost: { profile: row.profile } }),
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(() =>
      root.render(
        <SecretRequestCard
          environmentId={EnvironmentId.make("env")}
          projectedItem={{ item, visibility: "local" } as OrchestrationV2ProjectedTurnItem}
          iconColor="black"
        />,
      ),
    );

    expect(container.textContent).toContain("Deploy token");
    expect(container.textContent).toContain("Needed to publish the site");
    expect(container.querySelectorAll("input, button").length > 0).toBe(row.asks);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
