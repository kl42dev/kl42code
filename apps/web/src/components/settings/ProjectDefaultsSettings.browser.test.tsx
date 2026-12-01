import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    search: {},
    scope: { kind: "all", environmentIds: [] },
    environment: null,
    connectedEnvironments: [],
    targets: [],
    target: null,
  })) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_SERVER_SETTINGS,
    activePromptsEnabled: false,
    defaultActivePromptSkills: ["review"],
  })) as never,
}));

it("labels saved thread defaults as paused and keeps Manage available", async () => {
  await using screen = await render(<ProjectDefaultsSettings category="general" />);
  const row = page.elementLocator(screen.container.querySelector("#default-active-prompts")!);
  expect(row.getByText("Paused", { exact: true }).elements()).toHaveLength(1);
  await expect.element(row.getByText("1 configured", { exact: true })).toBeVisible();
  await expect.element(row.getByText("1 on", { exact: true })).not.toBeInTheDocument();
  await expect
    .element(row.getByRole("link", { name: "Manage" }))
    .toHaveAttribute("href", "/settings/skills?tab=environment");
});
