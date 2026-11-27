import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProviderEndpointSection } from "./ProviderEndpointSection";

const fixture = vi.hoisted(() => ({ mutate: vi.fn() }));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      mutateProviderInstance: {
        ...actual.serverEnvironment.mutateProviderInstance,
        permissionAtom: () => allowed,
      },
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => fixture.mutate) as never,
}));

const environmentId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("claude_gateway");
const driver = ProviderDriverKind.make("claudeAgent");

function section(instance: ProviderInstanceConfig) {
  return (
    <ProviderEndpointSection
      environmentId={environmentId}
      instanceId={instanceId}
      instance={instance}
      status={{ source: "instance", hostname: "gateway.example" }}
      readOnly={false}
    />
  );
}

it("resets a dirty endpoint draft when the saved settings change", async () => {
  fixture.mutate.mockReset();
  await using screen = await render(
    section({ driver, config: { endpointUrl: "https://gateway.example" } }),
  );
  const url = screen.getByRole("textbox", { name: "Base URL" });
  await userEvent.fill(url, "https://draft.example");
  await userEvent.click(
    screen.getByRole("switch", { name: "Ignore the machine's provider variables" }),
  );

  await screen.rerender(section({ driver, config: { endpointUrl: "https://remote.example" } }));
  await expect.element(url).toHaveValue("https://remote.example");
  await expect
    .element(screen.getByRole("switch", { name: "Ignore the machine's provider variables" }))
    .not.toBeChecked();
});

it.each([
  { action: "Clear credential", baseUrl: "https://gateway.example" },
  { action: "Clear endpoint", baseUrl: "" },
  { action: "Save", baseUrl: "https://saved.example" },
])("uses the server's reply after $action", async ({ action, baseUrl }) => {
  fixture.mutate.mockReset().mockResolvedValue(
    AsyncResult.success({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver,
          config: baseUrl
            ? {
                endpointUrl: baseUrl,
                ...(action === "Save" ? { ignoreMachineProviderVariables: true } : {}),
              }
            : {},
        },
      },
    }),
  );
  await using screen = await render(
    section({
      driver,
      config: { endpointUrl: "https://gateway.example", endpointCredential: "••••••" },
    }),
  );
  const url = screen.getByRole("textbox", { name: "Base URL" });
  const isolation = screen.getByRole("switch", { name: "Ignore the machine's provider variables" });
  await userEvent.fill(url, "https://draft.example");
  await userEvent.click(isolation);
  await userEvent.click(screen.getByRole("button", { name: action, exact: true }));

  await expect.element(url).toHaveValue(baseUrl);
  if (action === "Save") {
    await expect.element(isolation).toBeChecked();
  } else {
    await expect.element(isolation).not.toBeChecked();
  }
  await expect
    .element(screen.getByRole("button", { name: "Clear credential" }))
    .not.toBeInTheDocument();
});

it.each([
  { driver: "codex", offersType: false },
  { driver: "claudeAgent", offersType: true },
])(
  "offers a credential type selector only when it is used ($driver)",
  async ({ driver, offersType }) => {
    fixture.mutate.mockReset();
    await using screen = await render(section({ driver: ProviderDriverKind.make(driver) }));
    const selector = screen.getByRole("combobox", { name: "Endpoint credential type" });
    if (offersType) {
      await expect.element(selector).toBeVisible();
    } else {
      await expect.element(selector).not.toBeInTheDocument();
    }
  },
);
