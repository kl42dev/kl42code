import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    alert: vi.fn(),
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
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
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
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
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
vi.mock("../threads/ThreadActivePromptsSheet", () => ({
  ThreadActivePromptsSheet: () => null,
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => {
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

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: { projectSettingsOverrides: true, threadAutoSettlement: true },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.projectKey = "project";
  mocks.projectMembers = null;
  mocks.projectContextPolicyProps = [];
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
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
    act(() => root.render(<SettingsThreadsRouteScreen />));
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
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Auto-settle merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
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
});
