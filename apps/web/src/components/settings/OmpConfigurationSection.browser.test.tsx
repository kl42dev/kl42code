import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type OmpModelRolesState,
  type OmpSettingEntry,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const commands = vi.hoisted(() => ({
  getRoles: vi.fn(),
  setRole: vi.fn(),
  getSettings: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const permitted = <C extends object>(command: C) => ({
    ...command,
    permissionAtom: () => allowed,
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      getOmpModelRoles: permitted(actual.serverEnvironment.getOmpModelRoles),
      setOmpModelRole: permitted(actual.serverEnvironment.setOmpModelRole),
      getOmpSettings: permitted(actual.serverEnvironment.getOmpSettings),
      setOmpSetting: permitted(actual.serverEnvironment.setOmpSetting),
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../state/server");
  const byAtom = new Map<unknown, unknown>([
    [serverEnvironment.getOmpModelRoles, commands.getRoles],
    [serverEnvironment.setOmpModelRole, commands.setRole],
    [serverEnvironment.getOmpSettings, commands.getSettings],
    [serverEnvironment.setOmpSetting, commands.setSetting],
  ]);
  return {
    ...(await original()),
    useAtomCommand: ((atom: unknown) => byAtom.get(atom)) as never,
  };
});

import { OmpConfigurationSection } from "./OmpConfigurationSection";

const environmentId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("omp");
const project = { id: ProjectId.make("project-app"), title: "App" };

const ROLES: OmpModelRolesState = {
  storage: "global",
  roles: [
    {
      role: "smol",
      name: "Fast",
      section: "chat",
      global: "anthropic/claude-haiku",
      effective: "anthropic/claude-haiku",
      resolved: "anthropic/claude-haiku",
      provenance: "global",
      models: ["anthropic/claude-haiku"],
    },
  ],
};
const THRESHOLD: OmpSettingEntry = {
  path: "compaction.thresholdPercent",
  tab: "model",
  kind: "submenu",
  valueType: "number",
  label: "Compaction threshold",
  description: "When to compact",
  options: [
    { value: "default", label: "Model default" },
    { value: "80", label: "80%" },
  ],
  value: -1,
  defaultValue: -1,
  isSet: true,
  visible: true,
};
const API_KEY: OmpSettingEntry = {
  path: "providers.exampleApiKey",
  tab: "model",
  kind: "text",
  valueType: "string",
  label: "Example API key",
  description: "Key for the example provider",
  secret: true,
  isSet: true,
  visible: true,
};
const success = <A,>(value: A) => ({ _tag: "Success" as const, value });
const failure = { _tag: "Failure" as const, cause: Cause.fail(new Error("OMP is broken here")) };

function setup() {
  commands.getRoles.mockReset().mockResolvedValue(success(ROLES));
  commands.getSettings.mockReset().mockResolvedValue(
    success({
      tabs: [{ id: "model", label: "Model", groups: [] }],
      settings: [THRESHOLD, API_KEY],
    }),
  );
  commands.setSetting.mockReset();
  commands.setRole.mockReset();
}

const renderSection = () =>
  render(
    <OmpConfigurationSection
      environmentId={environmentId}
      instanceId={instanceId}
      projects={[project]}
      readOnly={false}
    />,
  );

it("never shows or edits one target's values after another target fails to load", async () => {
  setup();
  await using screen = await renderSection();
  await screen.getByRole("button", { name: "Load" }).click();
  await expect.element(screen.getByRole("combobox", { name: "Fast model" })).toBeVisible();

  commands.getRoles.mockResolvedValueOnce(failure);
  await screen.getByRole("combobox", { name: "Where OMP model roles apply" }).click();
  await page.getByRole("option", { name: "App" }).click();

  await expect.element(screen.getByRole("button", { name: "Load" })).toBeEnabled();
  await expect
    .element(screen.getByRole("combobox", { name: "Fast model" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("combobox", { name: "Compaction threshold" }))
    .not.toBeInTheDocument();
  expect(commands.getRoles).toHaveBeenLastCalledWith({
    environmentId,
    input: { instanceId, projectId: project.id },
  });
});

it("shows OMP's default sentinel and sends numeric choices in OMP's spelling", async () => {
  setup();
  commands.setSetting.mockResolvedValue(success({ ...THRESHOLD, value: 80 }));
  await using screen = await renderSection();
  await screen.getByRole("button", { name: "Load" }).click();
  const threshold = screen.getByRole("combobox", { name: "Compaction threshold" });
  await expect.element(threshold).toHaveTextContent("Model default");

  await threshold.click();
  await page.getByRole("option", { name: "80%" }).click();
  await expect.element(threshold).toHaveTextContent("80%");
  expect(commands.setSetting).toHaveBeenCalledWith({
    environmentId,
    input: { instanceId, projectId: null, path: THRESHOLD.path, value: "80" },
  });
});

it("offers to clear a stored credential", async () => {
  setup();
  commands.setSetting.mockResolvedValue(success({ ...API_KEY, isSet: false }));
  await using screen = await renderSection();
  await screen.getByRole("button", { name: "Load" }).click();
  await screen.getByRole("button", { name: "Reset" }).click();
  expect(commands.setSetting).toHaveBeenCalledWith({
    environmentId,
    input: { instanceId, projectId: null, path: API_KEY.path },
  });
  await expect.element(screen.getByRole("button", { name: "Reset" })).not.toBeInTheDocument();
});
