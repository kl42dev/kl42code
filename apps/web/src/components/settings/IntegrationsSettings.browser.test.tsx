import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  ProjectId,
  ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";

const environmentId = EnvironmentId.make("browser-settings");
const secondEnvironmentId = EnvironmentId.make("second-mac");
const REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";
const decodeServerConfig = Schema.decodeSync(ServerConfig);

function makeEnvironment(
  id: EnvironmentId,
  label: string,
  options: {
    readonly settings?: Partial<ServerSettings>;
    readonly managedPolicy?: ManagedPolicySummary;
  } = {},
): EnvironmentPresentation {
  const config = decodeServerConfig({
    environment: {
      environmentId: id,
      label,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace/browser",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
    ...(options.managedPolicy ? { managedPolicy: options.managedPolicy } : {}),
  });
  const serverConfig = options.settings
    ? { ...config, settings: { ...config.settings, ...options.settings } }
    : config;
  return {
    environmentId: id,
    label,
    displayUrl: `http://localhost:${id === environmentId ? 12345 : 12346}`,
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: id,
        label,
        httpBaseUrl: `http://localhost:${id === environmentId ? 12345 : 12346}`,
        wsBaseUrl: `ws://localhost:${id === environmentId ? 12345 : 12346}/ws`,
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig,
  };
}

const projects: Project[] = [
  {
    id: ProjectId.make("browser-project"),
    environmentId,
    title: "Browser project",
    workspaceRoot: "/workspace/browser",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

const state = vi.hoisted(() => ({
  environments: [] as EnvironmentPresentation[],
  updateSettings: vi.fn(),
}));

// Profiles, link target and the advanced rows only work in the desktop app.
vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: state.environments,
    presentationById: new Map(
      state.environments.map((environment) => [environment.environmentId, environment]),
    ),
  }),
  usePrimaryEnvironmentId: () => state.environments[0]?.environmentId ?? environmentId,
  usePrimaryEnvironment: () => state.environments[0] ?? null,
  readEnvironment: (id: EnvironmentId) =>
    state.environments.find((environment) => environment.environmentId === id) ?? null,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(state.environments.map((environment) => environment.environmentId)),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () =>
    new Map(
      state.environments.flatMap((environment) =>
        environment.serverConfig ? [[environment.environmentId, environment.serverConfig]] : [],
      ),
    ),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: "updateSettings" as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: unknown) =>
      command === "updateSettings" ? state.updateSettings : vi.fn()) as never,
  };
});

import { BrowserSettingsPanel } from "./IntegrationsSettings";
import { pendingScopedWritesAtom } from "./scopedSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});
const isInert = (element: Element) => element.closest("[inert]") !== null;

function setup(environments: EnvironmentPresentation[] = [makeEnvironment(environmentId, "Desk")]) {
  appAtomRegistry.set(pendingScopedWritesAtom, []);
  state.environments = environments;
  state.updateSettings
    .mockReset()
    .mockImplementation(
      async (request: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly patch: ServerSettingsPatch };
      }) => {
        const target = state.environments.find(
          (environment) => environment.environmentId === request.environmentId,
        );
        const value = target?.serverConfig
          ? applyServerSettingsPatch(target.serverConfig.settings, request.input.patch)
          : DEFAULT_SERVER_SETTINGS;
        return { _tag: "Success" as const, value };
      },
    );
}

it.each([
  { scope: "a project", search: { project: group!.projectKey } },
  {
    scope: "a checkout",
    search: { project: group!.projectKey, checkout: group!.memberProjects[0]!.physicalProjectKey },
  },
])("shows device preferences read-only for $scope", async ({ search }) => {
  setup();
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch(
    { browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }] },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={search} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  for (const name of ["Search engine", "Open links in"]) {
    expect(isInert(screen.getByRole("combobox", { name }).element())).toBe(true);
  }
  expect(isInert(screen.getByRole("switch", { name: "Agent browser access" }).element())).toBe(
    false,
  );
  await expect
    .element(screen.getByRole("switch", { name: "WSurf Micro Window" }))
    .not.toBeInTheDocument();
  // Profiles save for this device in every scope, but the default profile is a device preference.
  await expect.element(screen.getByRole("button", { name: "Add profile" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Work options" }));
  await expect
    .element(page.getByRole("menuitem", { name: "Set as default" }))
    .toHaveAttribute("aria-disabled", "true");
});

it("shows the WSurf Micro Window toggle at environment scope", async () => {
  setup();
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  const toggle = screen.getByRole("switch", { name: "WSurf Micro Window" });
  await expect.element(toggle).toBeInTheDocument();
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  expect(isInert(toggle.element())).toBe(false);
});

it("discards unsaved WSurf token drafts and open pickers when destinations change or another environment reconnects", async () => {
  setup([
    makeEnvironment(environmentId, "Desk", {
      settings: {
        wsurfPreviewHost: { enabled: true, socketPath: "", pairingToken: "", access: "control" },
      },
    }),
  ]);
  await ensureClientSettingsHydrated();
  const renderAll = () => (
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>
  );
  await using screen = await render(renderAll(), { router: "/settings/browser" });

  const tokenInput = screen.getByLabelText("WSurf pairing token");
  await userEvent.type(tokenInput, "desk-only-secret");
  // Blurring the field must not commit the token.
  await userEvent.click(document.body);
  expect(state.updateSettings).not.toHaveBeenCalled();
  await expect.element(tokenInput).toHaveValue("desk-only-secret");
  await userEvent.click(screen.getByRole("combobox", { name: "WSurf access" }));
  await expect.element(page.getByRole("option", { name: /Developer/ })).toBeInTheDocument();

  // Reconnecting a second environment under All environments discards the draft and closes the picker.
  state.environments = [
    ...state.environments,
    makeEnvironment(secondEnvironmentId, "Studio", {
      settings: {
        wsurfPreviewHost: { enabled: true, socketPath: "", pairingToken: "", access: "control" },
      },
    }),
  ];
  await screen.rerender(renderAll());
  await expect.element(page.getByRole("option", { name: /Developer/ })).not.toBeInTheDocument();
  await expect.element(screen.getByLabelText("WSurf pairing token")).toHaveValue("");
  await userEvent.click(screen.getByLabelText("WSurf pairing token"));
  await userEvent.keyboard("{Enter}");
  expect(state.updateSettings).not.toHaveBeenCalled();

  // Switching the selected machine also discards an unsaved draft.
  await screen.rerender(
    <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.type(screen.getByLabelText("WSurf pairing token"), "another-draft");
  await screen.rerender(
    <SettingsScopeProvider search={{ machine: secondEnvironmentId }} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
  );
  await expect.element(screen.getByLabelText("WSurf pairing token")).toHaveValue("");
  expect(state.updateSettings).not.toHaveBeenCalled();
});

it("uses explicit Save for WSurf pairing tokens so Clear never submits the edited draft first", async () => {
  setup([
    makeEnvironment(environmentId, "Desk", {
      settings: {
        wsurfPreviewHost: {
          enabled: true,
          socketPath: "",
          pairingToken: REDACTED,
          access: "control",
        },
      },
    }),
  ]);
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  const tokenInput = screen.getByLabelText("WSurf pairing token");
  await userEvent.type(tokenInput, "typed-before-clear");
  await userEvent.click(screen.getByRole("button", { name: "Clear WSurf pairing token" }));

  await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledOnce());
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId,
    input: { patch: { wsurfPreviewHost: { pairingToken: "" } } },
  });
  await expect.element(tokenInput).toHaveValue("");

  // Explicit Save via Enter and via the button both commit and clear the draft.
  state.updateSettings.mockClear();
  await userEvent.type(tokenInput, "  tok-enter  ");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledOnce());
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId,
    input: { patch: { wsurfPreviewHost: { pairingToken: "tok-enter" } } },
  });
  await expect.element(tokenInput).toHaveValue("");

  state.updateSettings.mockClear();
  await userEvent.type(tokenInput, "tok-button");
  await userEvent.click(screen.getByRole("button", { name: "Replace" }));
  await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledOnce());
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId,
    input: { patch: { wsurfPreviewHost: { pairingToken: "tok-button" } } },
  });
  await expect.element(tokenInput).toHaveValue("");
});

it("locks only the leaf WSurf control named by managed policy while whole-object locks disable all", async () => {
  setup([
    makeEnvironment(environmentId, "Desk", {
      settings: {
        wsurfPreviewHost: {
          enabled: true,
          socketPath: "/tmp/wsurf.sock",
          pairingToken: REDACTED,
          access: "control",
        },
      },
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: ["wsurfPreviewHost.socketPath"],
      },
    }),
  ]);
  await ensureClientSettingsHydrated();
  const renderPanel = () => (
    <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>
  );
  await using screen = await render(renderPanel(), { router: "/settings/browser" });

  expect(isInert(screen.getByLabelText("WSurf socket path").element())).toBe(true);
  expect(isInert(screen.getByRole("switch", { name: "WSurf Micro Window" }).element())).toBe(false);
  expect(isInert(screen.getByLabelText("WSurf pairing token").element())).toBe(false);
  expect(isInert(screen.getByRole("button", { name: "Clear WSurf pairing token" }).element())).toBe(
    false,
  );
  expect(isInert(screen.getByRole("combobox", { name: "WSurf access" }).element())).toBe(false);

  // Locking the whole object still disables every WSurf leaf control.
  state.environments = [
    makeEnvironment(environmentId, "Desk", {
      settings: {
        wsurfPreviewHost: {
          enabled: true,
          socketPath: "/tmp/wsurf.sock",
          pairingToken: REDACTED,
          access: "control",
        },
      },
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: ["wsurfPreviewHost"],
      },
    }),
  ];
  await screen.rerender(renderPanel());

  expect(isInert(screen.getByRole("switch", { name: "WSurf Micro Window" }).element())).toBe(true);
  expect(isInert(screen.getByLabelText("WSurf pairing token").element())).toBe(true);
  expect(isInert(screen.getByRole("combobox", { name: "WSurf access" }).element())).toBe(true);
  expect(isInert(screen.getByLabelText("WSurf socket path").element())).toBe(true);
});

it("updates the WSurf access tier", async () => {
  setup([
    makeEnvironment(environmentId, "Desk", {
      settings: {
        wsurfPreviewHost: { enabled: true, socketPath: "", pairingToken: "", access: "control" },
      },
    }),
  ]);
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  const accessSelect = screen.getByRole("combobox", { name: "WSurf access" });
  await expect.element(accessSelect).toHaveTextContent("Control");
  await userEvent.click(accessSelect);
  await userEvent.click(page.getByRole("option", { name: /Developer/ }));

  await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledOnce());
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId,
    input: { patch: { wsurfPreviewHost: { access: "developer" } } },
  });
});
