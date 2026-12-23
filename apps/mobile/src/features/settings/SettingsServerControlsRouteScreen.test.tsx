import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ManagedPolicySummary,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { createContext, useContext, type ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    alert: vi.fn(),
    navigate: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    readOnly: new Set<string>(),
    projectSelected: false,
    projectKey: "project",
    projectMembers: null as ReadonlyArray<{
      readonly environmentId: string;
      readonly id: string;
      readonly workspaceRoot?: string;
    }> | null,
    projectContextPolicyProps: [] as Array<{
      readonly scopeKey: string;
      readonly isAggregate: boolean;
      readonly writableCount: number;
    }>,
    filterVersion: 0,
    filterListeners: new Set<() => void>(),
  },
}));

const ScopeRevisionContext = createContext(0);

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./SessionImportSection", () => ({ SessionImportSection: () => null }));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerSection", () => ({ IssueTrackerSection: () => null }));
vi.mock("./components/ProjectContextPolicySection", () => ({
  ProjectContextPolicySection: (props: {
    readonly scopeKey: string;
    readonly state: { readonly isAggregate: boolean; readonly writableCount: number };
  }) => {
    mocks.projectContextPolicyProps.push({
      scopeKey: props.scopeKey,
      isAggregate: props.state.isAggregate,
      writableCount: props.state.writableCount,
    });
    return null;
  },
}));
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => {
    useContext(ScopeRevisionContext);
    return new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    );
  },
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/SecretTextInput", () => ({
  SecretTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    onSubmitEditing,
    editable,
  }: {
    accessibilityLabel?: string;
    value: string;
    onChangeText: (text: string) => void;
    onSubmitEditing?: (text: string) => void;
    editable?: boolean;
  }) => (
    <input
      type="password"
      aria-label={accessibilityLabel}
      value={value}
      disabled={editable === false}
      onChange={(event) => onChangeText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onSubmitEditing?.(value);
      }}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    selected: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" aria-checked={selected} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({
  SettingsRow: ({
    label,
    value,
    disabled,
    onPress,
  }: {
    label: string;
    value?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button data-settings-row={label} data-value={value} disabled={disabled} onClick={onPress}>
      {label}
      {value ? `: ${value}` : ""}
    </button>
  ),
}));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => {
    useContext(ScopeRevisionContext);
    useSyncExternalStore(
      (listener) => {
        mocks.filterListeners.add(listener);
        return () => mocks.filterListeners.delete(listener);
      },
      () => mocks.filterVersion,
    );
    return {
      selectedTargets: mocks.targets,
      projectGroups: [
        {
          key: mocks.projectKey,
          label: "Project",
          members: mocks.targets.map((target) => ({
            project: { environmentId: target.environmentId, id: mocks.projectKey },
          })),
        },
      ],
      selectedProjectKey: mocks.projectSelected ? mocks.projectKey : null,
      selectedProjectGroup: mocks.projectSelected
        ? { key: mocks.projectKey, label: "Project" }
        : undefined,
      selectedProjectMembers: mocks.projectSelected
        ? (mocks.projectMembers ??
          mocks.targets.map((target) => ({
            environmentId: target.environmentId,
            id: mocks.projectKey,
          })))
        : [],
    };
  },
}));

import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(
  environmentId: string,
  label: string,
  options: {
    readonly settings?: Partial<ServerSettings>;
    readonly managedPolicy?: ManagedPolicySummary;
    readonly capabilities?: Record<string, boolean>;
  } = {},
) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
        ...options.settings,
      },
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
          ...options.capabilities,
        },
      },
      ...(options.managedPolicy ? { managedPolicy: options.managedPolicy } : {}),
    },
  };
}

let root: Root;
let container: HTMLDivElement;
let revision = 0;

function renderThreads() {
  revision += 1;
  act(() =>
    root.render(
      <ScopeRevisionContext value={revision}>
        <SettingsThreadsRouteScreen />
      </ScopeRevisionContext>,
    ),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  revision = 0;
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.projectKey = "project";
  mocks.projectMembers = null;
  mocks.projectContextPolicyProps = [];
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.navigate.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("holds auto-settle changes until a pending project override write settles", async () => {
    mocks.projectSelected = true;
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    renderThreads();
    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;

    act(() => toggle("Agent browser access").click());
    act(() => toggle("Auto-settle merged threads").click());

    // Both rewrite the whole project override, so a second write planned now would drop the first.
    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    renderThreads();

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("toggles WSurf Micro Window at environment scope and disables it at project scope", async () => {
    renderThreads();
    const toggle = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === "WSurf Micro Window",
      )!;

    expect(toggle().disabled).toBe(false);
    await act(async () => {
      toggle().click();
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { wsurfPreviewHost: { enabled: true } } },
    });

    mocks.projectSelected = true;
    renderThreads();
    expect(toggle().disabled).toBe(true);
  });

  it("discards a typed WSurf pairing token draft when switching target environments", () => {
    const macA = environment("mac-a", "Mac A", {
      settings: {
        wsurfPreviewHost: { enabled: true, socketPath: "", pairingToken: "", access: "control" },
      },
    });
    const macB = environment("mac-b", "Mac B", {
      settings: {
        wsurfPreviewHost: { enabled: true, socketPath: "", pairingToken: "", access: "control" },
      },
    });
    mocks.targets = [macA];
    renderThreads();

    const tokenInput = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="WSurf pairing token"]')!;
    const saveButton = () =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Save",
      )!;

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(tokenInput(), "mac-a-secret");
      tokenInput().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(tokenInput().value).toBe("mac-a-secret");
    expect(saveButton().disabled).toBe(false);

    // Switching to Mac B keeps the screen mounted but discards the draft for Mac A.
    mocks.targets = [macB];
    renderThreads();
    expect(tokenInput().value).toBe("");
    expect(saveButton().disabled).toBe(true);
    act(() => saveButton().click());
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    // Reconnecting another environment alongside Mac B also discards an unsaved draft.
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(tokenInput(), "mac-b-secret");
      tokenInput().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(tokenInput().value).toBe("mac-b-secret");
    mocks.targets = [macB, macA];
    renderThreads();
    expect(tokenInput().value).toBe("");
    expect(saveButton().disabled).toBe(true);
  });

  it("checks leaf managed-policy locks per WSurf control and updates WSurf access", async () => {
    const wsurfSettings = {
      wsurfPreviewHost: {
        enabled: true,
        socketPath: "",
        pairingToken: "\u2022\u2022\u2022\u2022\u2022\u2022",
        access: "control" as const,
      },
    };
    mocks.targets = [
      environment("mac-a", "Mac A", {
        settings: wsurfSettings,
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: ["wsurfPreviewHost.socketPath"],
        },
      }),
    ];
    renderThreads();

    const wsurfSwitch = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === "WSurf Micro Window",
      )!;
    const tokenInput = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="WSurf pairing token"]')!;
    const developerChoice = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (button) => button.textContent === "Developer",
      )!;

    expect(wsurfSwitch().disabled).toBe(false);
    expect(tokenInput().disabled).toBe(false);
    expect(developerChoice().disabled).toBe(false);

    await act(async () => {
      developerChoice().click();
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "mac-a",
      input: { patch: { wsurfPreviewHost: { access: "developer" } } },
    });

    // Locking only pairingToken leaves the switch and access tier editable.
    mocks.targets = [
      environment("mac-a", "Mac A", {
        settings: wsurfSettings,
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: ["wsurfPreviewHost.pairingToken"],
        },
      }),
    ];
    renderThreads();
    expect(wsurfSwitch().disabled).toBe(false);
    expect(tokenInput().disabled).toBe(true);
    expect(developerChoice().disabled).toBe(false);

    // Locking the whole object disables every WSurf control.
    mocks.targets = [
      environment("mac-a", "Mac A", {
        settings: wsurfSettings,
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: ["wsurfPreviewHost"],
        },
      }),
    ];
    renderThreads();
    expect(wsurfSwitch().disabled).toBe(true);
    expect(tokenInput().disabled).toBe(true);
    expect(developerChoice().disabled).toBe(true);
  });

  it("changes the ProjectContextPolicySection scopeKey across project, membership, and checkout switches and keeps aggregate state when a checkout goes offline", () => {
    const notifyFilter = () => {
      mocks.filterVersion += 1;
      for (const listener of mocks.filterListeners) listener();
    };

    mocks.projectSelected = true;
    mocks.projectKey = "project-a";
    mocks.targets = [environment("local", "Local"), environment("remote", "Remote")];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    mocks.projectKey = "project-b";
    act(() => notifyFilter());

    // Simulate remote checkout going offline while the aggregate scope still has both members.
    mocks.projectMembers = [
      { environmentId: "local", id: "project-b", workspaceRoot: "/work/b-local" },
      { environmentId: "remote", id: "project-b", workspaceRoot: "/work/b-remote" },
    ];
    mocks.targets = [environment("local", "Local")];
    act(() => notifyFilter());

    // Narrow to the single concrete checkout on local: scopeKey changes AND isAggregate drops to false.
    mocks.projectMembers = [
      { environmentId: "local", id: "project-b", workspaceRoot: "/work/b-local" },
    ];
    act(() => notifyFilter());

    expect(mocks.projectContextPolicyProps).toEqual([
      {
        scopeKey: "project-a|local:project-a,remote:project-a|local:project-a,remote:project-a",
        isAggregate: true,
        writableCount: 0,
      },
      {
        scopeKey: "project-b|local:project-b,remote:project-b|local:project-b,remote:project-b",
        isAggregate: true,
        writableCount: 0,
      },
      {
        scopeKey: "project-b|local:project-b,remote:project-b|local:project-b",
        isAggregate: true,
        writableCount: 0,
      },
      {
        scopeKey: "project-b|local:project-b|local:project-b",
        isAggregate: false,
        writableCount: 0,
      },
    ]);
  });

  it("shows compact Skills defaults in Settings -> Threads across env, paused, single project, grouped project, and multi-env scopes", () => {
    const skillsRow = () =>
      container.querySelector<HTMLButtonElement>('[data-settings-row="Default active prompts"]');
    const caps = { activePrompts: true, skillInventory: true };

    // 1. Single environment with 2 default skills
    mocks.targets = [
      environment("local", "Local", {
        capabilities: caps,
        settings: { activePromptsEnabled: true, defaultActivePromptSkills: ["review", "lint"] },
      }),
    ];
    renderThreads();
    expect(skillsRow()?.disabled).toBe(false);
    expect(skillsRow()?.dataset.value).toBe("2 skills");
    act(() => skillsRow()!.click());
    expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
      environmentId: "local",
      savedThreadId: null,
      draftProjectId: null,
      isScratch: false,
      requestedTab: "environment",
    });

    // 2. Paused (D-3): row remains visible and still opens Skills
    mocks.targets = [
      environment("local", "Local", {
        capabilities: caps,
        settings: { activePromptsEnabled: false, defaultActivePromptSkills: ["review", "lint"] },
      }),
    ];
    renderThreads();
    expect(skillsRow()?.disabled).toBe(false);
    expect(skillsRow()?.dataset.value).toBe("2 skills · Paused");

    // 3. Single project with no skills ("Off")
    mocks.projectSelected = true;
    mocks.projectKey = "proj-1";
    mocks.targets = [
      environment("local", "Local", {
        capabilities: caps,
        settings: { activePromptsEnabled: true, defaultActivePromptSkills: [] },
      }),
    ];
    renderThreads();
    expect(skillsRow()?.disabled).toBe(false);
    expect(skillsRow()?.dataset.value).toBe("Off");
    act(() => skillsRow()!.click());
    expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
      environmentId: "local",
      savedThreadId: null,
      draftProjectId: "proj-1",
      isScratch: false,
      requestedTab: "project",
    });

    // 4. Same-environment grouped project with differing pins -> "Mixed" + groupProjectIds
    mocks.projectMembers = [
      { environmentId: "local", id: "proj-a", workspaceRoot: "/work/a" },
      { environmentId: "local", id: "proj-b", workspaceRoot: "/work/b" },
    ];
    mocks.targets = [
      environment("local", "Local", {
        capabilities: caps,
        settings: {
          activePromptsEnabled: true,
          projectSettingsOverrides: {
            [ProjectId.make("proj-a")]: { defaultActivePromptSkills: ["review"] },
            [ProjectId.make("proj-b")]: { defaultActivePromptSkills: [] },
          },
        },
      }),
    ];
    renderThreads();
    expect(skillsRow()?.disabled).toBe(false);
    expect(skillsRow()?.dataset.value).toBe("Mixed");
    act(() => skillsRow()!.click());
    expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
      environmentId: "local",
      savedThreadId: null,
      draftProjectId: null,
      isScratch: false,
      requestedTab: "project",
      groupProjectIds: ["proj-a", "proj-b"],
    });

    // 5. Multi-environment selection -> disabled with summary + reason
    mocks.projectSelected = false;
    mocks.projectMembers = null;
    mocks.targets = [
      environment("local", "Local", {
        capabilities: caps,
        settings: { activePromptsEnabled: true, defaultActivePromptSkills: ["review"] },
      }),
      environment("remote", "Remote", {
        capabilities: caps,
        settings: { activePromptsEnabled: true, defaultActivePromptSkills: [] },
      }),
    ];
    renderThreads();
    expect(skillsRow()?.disabled).toBe(true);
    expect(skillsRow()?.dataset.value).toContain("Mixed");
    expect(skillsRow()?.dataset.value).toContain("Select one environment to manage.");
  });
});
