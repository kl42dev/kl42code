import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import * as settings from "../../hooks/useSettings";
import * as environments from "../../state/environments";
import { ChatModeSettingsSection } from "./ChatModeSettingsSection";

vi.mock("../../hooks/useSettings", { spy: true });
vi.mock("../../state/environments", { spy: true });

it.each([
  { disabled: true, status: "Offline" },
  { disabled: false, status: "Offer Chat off" },
])("keeps an unavailable saved primary visible ($status)", async ({ disabled, status }) => {
  using cleanup = new DisposableStack();
  const previousSettings = settings.getClientSettings();
  cleanup.defer(() => settings.__setClientSettingsForTests(previousSettings));
  const environmentId = EnvironmentId.make("saved-primary");
  settings.__setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    primaryChatEnvironmentId: environmentId,
  });
  using _environments = vi.spyOn(environments, "useEnvironments").mockReturnValue({
    environments: [
      {
        environmentId,
        label: "Workstation",
        entry: { enabled: !disabled },
        connection: { phase: disabled ? "offline" : "connected" },
        serverConfig: disabled
          ? null
          : {
              settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: false },
              scratchWorkspaceRoot: "/scratch",
              environment: {
                platform: { os: "darwin", arch: "arm64" },
                capabilities: { offerChatSetting: true },
              },
            },
      } as unknown as environments.EnvironmentPresentation,
    ],
    isReady: true,
  } as ReturnType<typeof environments.useEnvironments>);
  using persist = vi.spyOn(settings, "persistClientSettingsPatch").mockResolvedValue(undefined);
  await using screen = await render(<ChatModeSettingsSection />);
  const primary = screen.getByRole("combobox", { name: "Primary chat environment" });

  await expect.element(primary).toBeEnabled();
  await expect.element(primary.getByText("Workstation", { exact: true })).toBeVisible();
  await expect.element(primary.getByText(status, { exact: true })).toBeVisible();
  expect(settings.getClientSettings().primaryChatEnvironmentId).toBe(environmentId);
  expect(persist).not.toHaveBeenCalled();

  await primary.click();
  await page.getByRole("option", { name: "Automatic" }).click();
  expect(persist).toHaveBeenCalledExactlyOnceWith({ primaryChatEnvironmentId: null });
});
