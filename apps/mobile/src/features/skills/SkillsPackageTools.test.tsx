import { RegistryContext } from "@effect/atom-react";
import { CommonActions } from "@react-navigation/native";
import {
  describeConnectRegistrySpace,
  formatConnectRegistryTeamChoices,
  type ConnectRegistryState,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import type { SkillsManagerAdapter } from "@t3tools/client-runtime/state/skillsManager";
import { skillsManagerFixture } from "@t3tools/client-runtime/state/skillsManager.fixture";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { WsConnectMyTeam } from "@t3tools/contracts/wsConnectAuth";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const captured = vi.hoisted(() => ({
  workflowState: null as ConnectRegistryState | null,
  workflow: null as ConnectRegistryWorkflow | null,
}));

vi.mock("gt-react-native", () => ({
  useGT: () => (text: string, vars?: Record<string, unknown>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : text,
  useLocale: () => "en",
  useMessages: () => (text: string) => text,
}));

vi.mock("react-native", () => ({
  View: ({
    children,
    pointerEvents,
    accessibilityElementsHidden,
    importantForAccessibility,
  }: {
    children?: ReactNode;
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
  }) => (
    <div
      data-pointer-events={pointerEvents}
      aria-hidden={accessibilityElementsHidden ? "true" : undefined}
      data-important-for-accessibility={importantForAccessibility}
      onClickCapture={(event) => {
        if (pointerEvents === "none") event.stopPropagation();
      }}
    >
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      disabled={Boolean(disabled)}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { navigate: vi.fn() },
  useNavigation: () => ({ dispatch: vi.fn() }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      disabled={Boolean(disabled)}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../../components/ui/ThemedSwitch", () => ({ ThemedSwitch: () => null }));
vi.mock("../../i18n/I18nProvider", () => ({
  I18nProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../cloud/publicConfig", () => ({ isWsConnectAvailable: () => true }));
vi.mock("../cloud/wsConnect", () => ({ useHasConnectRegistryPublicConfig: () => true }));

const mockLibraryPermission = Atom.make(true);
const mockLibraryConfig = Atom.make({
  environment: { capabilities: { libraryMcpAuthorV1: true } },
  libraryManagement: 1,
  libraryCheckoutLock: 1,
  libraryPortable: 1,
});
const mockLibraryCommand = {
  label: "Library test command",
  permissionAtom: () => mockLibraryPermission,
};

vi.mock("../../state/connectRegistry", () => ({
  useConnectRegistryWorkflow: () => [captured.workflow, captured.workflowState] as const,
}));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/library", () => ({
  library: new Proxy({}, { get: () => mockLibraryCommand }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => mockLibraryConfig },
}));
vi.mock("../settings/components/LibraryGithubSource", () => ({ LibraryGithubSource: () => null }));
vi.mock("../settings/components/LibraryTransfer", () => ({ LibraryTransfer: () => null }));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { SkillsConnectPackageTools } from "./SkillsConnectPackageTools";
import { SkillsLocalPackageTools } from "./SkillsLocalPackageTools";

const betaTeam: WsConnectMyTeam = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Beta Team",
  archivedAt: null,
  legacyDefault: false,
  role: "member",
};

function makeRegistryState(overrides: Partial<ConnectRegistryState> = {}): ConnectRegistryState {
  const teams = [betaTeam];
  const teamChoices = formatConnectRegistryTeamChoices(teams);
  const space = overrides.space ?? "private";
  const activeTeamChoice = teamChoices.find((choice) => choice.scope === space) ?? null;
  return {
    accountId: "user-1",
    scopeVersion: 1,
    space,
    teamAvailable: true,
    teamScopes: true,
    teams,
    teamChoices,
    teamsStatus: "ready",
    activeTeam: activeTeamChoice?.team ?? null,
    activeTeamChoice,
    spaceDescriptor: describeConnectRegistrySpace({ space, teamChoices, activeTeamChoice }),
    canManage: true,
    availability: {
      status: "ready",
      capabilities: {
        schemaVersion: 1,
        portableSchemaVersion: 1,
        limits: {
          revisionDecodedBytes: 1,
          revisionFiles: 1,
          requestBodyBytes: 1,
          accountStoredBytes: 1,
          accountRevisions: 1,
          accountProjects: 1,
          projectPlacements: 1,
          selectionEntries: 1,
          pageSize: 1,
        },
        teamScopes: true,
        publisherAttribution: true,
      },
    },
    refreshing: false,
    refreshError: null,
    busy: false,
    error: null,
    packages: { items: [], nextCursor: null },
    projects: { items: [], nextCursor: null },
    revisions: null,
    publish: null,
    published: null,
    pull: null,
    pulled: null,
    removal: null,
    registrationId: null,
    draft: null,
    ...overrides,
  };
}

function makeAdapter() {
  return {
    closePackageTools: vi.fn(),
    loadPackageHistory: vi.fn(),
    openCheckout: vi.fn(),
    previewPull: vi.fn(),
    removeRevision: vi.fn(),
    retry: vi.fn(),
  } as unknown as SkillsManagerAdapter;
}

describe("Round F Item 4 (P1-4): disabled Package tools host wrapper", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let registry: AtomRegistry.AtomRegistry;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    registry = AtomRegistry.make();
    vi.mocked(CommonActions.navigate).mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    registry.dispose();
  });

  it("blocks Connect Refresh while detail.tools is disabled, keeps the typed reason readable above, and re-enables when tools enable", () => {
    const refresh = vi.fn();
    captured.workflow = { refresh } as unknown as ConnectRegistryWorkflow;
    captured.workflowState = makeRegistryState();
    const snapshot = skillsManagerFixture.scopedPackageToolsDirectoryLoading;
    const pkgDetail = snapshot.detail;
    if (pkgDetail?.kind !== "package") throw new Error("Missing package detail");
    const adapter = makeAdapter();

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SkillsConnectPackageTools adapter={adapter} snapshot={snapshot} detail={pkgDetail} />
        </RegistryContext.Provider>,
      ),
    );

    const refreshBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Refresh",
    )!;
    expect(refreshBtn).toBeDefined();
    act(() => refreshBtn.click());
    expect(refresh).not.toHaveBeenCalled();
    const inertWrapper = refreshBtn.closest('[data-pointer-events="none"]');
    expect(inertWrapper).not.toBeNull();
    expect(inertWrapper?.getAttribute("aria-hidden")).toBe("true");
    expect(inertWrapper?.getAttribute("data-important-for-accessibility")).toBe(
      "no-hide-descendants",
    );
    // Typed reason stays readable outside the inert wrapper
    const reasonSpan = [...container.querySelectorAll("span")].find((s) =>
      s.textContent?.includes("Checking for updates"),
    );
    expect(reasonSpan).toBeDefined();
    expect(reasonSpan?.closest('[aria-hidden="true"]')).toBeNull();
    // Close Package tools remains clickable outside the inert wrapper
    const closeBtn = [...container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Close Package tools",
    )!;
    expect(closeBtn.closest('[data-pointer-events="none"]')).toBeNull();

    // Re-enabling detail.tools restores touch and accessibility
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SkillsConnectPackageTools
            adapter={adapter}
            snapshot={snapshot}
            detail={{ ...pkgDetail, tools: { enabled: true, reason: null } }}
          />
        </RegistryContext.Provider>,
      ),
    );
    const enabledRefresh = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Refresh",
    )!;
    expect(enabledRefresh.closest('[data-pointer-events="none"]')).toBeNull();
    act(() => enabledRefresh.click());
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("blocks Connect Sign in navigation while detail.tools is disabled", () => {
    captured.workflow = {} as ConnectRegistryWorkflow;
    captured.workflowState = makeRegistryState({
      availability: { status: "signed-out" },
      packages: null,
      projects: null,
      revisions: null,
    });
    const snapshot = skillsManagerFixture.scopedPackageToolsDirectoryLoading;
    const pkgDetail = snapshot.detail;
    if (pkgDetail?.kind !== "package") throw new Error("Missing package detail");
    const adapter = makeAdapter();

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SkillsConnectPackageTools adapter={adapter} snapshot={snapshot} detail={pkgDetail} />
        </RegistryContext.Provider>,
      ),
    );
    const signInBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Sign in",
    )!;
    expect(signInBtn).toBeDefined();
    act(() => signInBtn.click());
    expect(CommonActions.navigate).not.toHaveBeenCalled();
  });

  it("blocks nested Local ProjectRegistry Refresh while detail.tools is disabled without false disconnect", () => {
    const refresh = vi.fn();
    captured.workflow = { refresh } as unknown as ConnectRegistryWorkflow;
    captured.workflowState = makeRegistryState();
    const base = skillsManagerFixture.package;
    if (base.detail?.kind !== "package") throw new Error("Missing package detail");
    const adapter = makeAdapter();
    const envId = EnvironmentId.make("env-1");
    const projectId = ProjectId.make("local-1");
    const snapshot = {
      ...base,
      target: {
        ...base.target,
        environmentId: envId,
        project: {
          projectId,
          environmentId: envId,
          title: "Project",
          workspaceRoot: "/project",
        },
      },
      toolsTarget: { kind: "local" as const, ref: null },
    };
    const disabledDetail = {
      ...base.detail,
      target: { kind: "local" as const, ref: null },
      tools: { enabled: false as const, reason: "checking" as const },
    };

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SkillsLocalPackageTools adapter={adapter} snapshot={snapshot} detail={disabledDetail} />
        </RegistryContext.Provider>,
      ),
    );

    const refreshBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Refresh",
    )!;
    expect(refreshBtn).toBeDefined();
    act(() => refreshBtn.click());
    expect(refresh).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Environment disconnected");
    const reasonSpan = [...container.querySelectorAll("span")].find((s) =>
      s.textContent?.includes("Checking for updates"),
    );
    expect(reasonSpan).toBeDefined();
    expect(reasonSpan?.closest('[aria-hidden="true"]')).toBeNull();
    const inertWrapper = refreshBtn.closest('[data-pointer-events="none"]');
    expect(inertWrapper?.getAttribute("aria-hidden")).toBe("true");
    expect(inertWrapper?.getAttribute("data-important-for-accessibility")).toBe(
      "no-hide-descendants",
    );

    // Close Package tools stays active outside the inert boundary
    const closeBtn = [...container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Close Package tools",
    )!;
    act(() => closeBtn.click());
    expect(adapter.closePackageTools).toHaveBeenCalledTimes(1);
  });
});
