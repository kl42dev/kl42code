import { isolateBidiText } from "@t3tools/client-runtime/relay";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type {
  ConnectRegistryProjectId,
  ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId, LibraryRevisionId } from "@t3tools/contracts/library";
import type { WsConnectMyTeam } from "@t3tools/contracts/wsConnectAuth";
import {
  connectRegistryTeamScope,
  describeConnectRegistrySpace,
  formatConnectRegistryTeamChoices,
  type ConnectRegistryState,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type MenuAction = { readonly id: string; readonly title: string; readonly state?: "on" | "off" };
type CapturedMenu = {
  readonly accessibilityLabel?: string;
  readonly actions: ReadonlyArray<MenuAction>;
  readonly onPressAction: (event: { readonly nativeEvent: { readonly event: string } }) => void;
};
type CapturedSegmented = {
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly selected: string;
  readonly onSelect: (value: string) => void;
};
type CapturedButton = {
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
};

const captured = vi.hoisted(() => ({
  menu: null as CapturedMenu | null,
  menuRenders: 0,
  publicationCalls: 0,
  segmented: null as CapturedSegmented | null,
  buttons: new Map<string, CapturedButton>(),
  workflowState: null as ConnectRegistryState | null,
  workflow: null as ConnectRegistryWorkflow | null,
  workflowOptions: undefined as unknown,
}));

vi.mock(import("@t3tools/client-runtime/state/connectRegistry"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    registryEntryPublication: (
      ...args: Parameters<typeof mod.registryEntryPublication>
    ): ReturnType<typeof mod.registryEntryPublication> => {
      captured.publicationCalls += 1;
      return mod.registryEntryPublication(...args);
    },
  };
});

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => <div data-accessibility-label={accessibilityLabel}>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { navigate: vi.fn() },
  useNavigation: () => ({ dispatch: vi.fn() }),
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: CapturedButton) => {
    captured.buttons.set(props.label, props);
    return (
      <button type="button" disabled={props.disabled} onClick={props.onPress}>
        {props.label}
      </button>
    );
  },
}));
vi.mock("../../../components/ui/Menu", () => ({
  Menu: (props: CapturedMenu & { readonly children?: ReactNode }) => {
    captured.menuRenders += 1;
    captured.menu = {
      accessibilityLabel: props.accessibilityLabel,
      actions: props.actions,
      onPressAction: props.onPressAction,
    };
    return <div>{props.children}</div>;
  },
}));
vi.mock("../../../components/ui/SegmentedControl", () => ({
  SegmentedControl: (props: CapturedSegmented) => {
    captured.segmented = props;
    return null;
  },
}));
vi.mock("../../../i18n/I18nProvider", () => ({
  I18nProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../cloud/publicConfig", () => ({
  isWsConnectAvailable: () => true,
}));
vi.mock("../../cloud/wsConnect", () => ({
  useHasConnectRegistryPublicConfig: () => true,
}));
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

vi.mock("../../../state/connectRegistry", () => ({
  useConnectRegistryWorkflow: (options?: unknown) => {
    captured.workflowOptions = options;
    return [captured.workflow, captured.workflowState] as const;
  },
}));
vi.mock("../../../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
}));
vi.mock("../../../state/library", () => ({
  library: new Proxy({}, { get: () => mockLibraryCommand }),
}));
vi.mock("../../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => mockLibraryConfig },
}));
vi.mock("./LibraryGithubSource", () => ({ LibraryGithubSource: () => null }));
vi.mock("./LibraryTransfer", () => ({ LibraryTransfer: () => null }));
vi.mock("./SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { RegistryManagementNotice, RegistrySpacePicker } from "./ConnectRegistryParts";
import { ConnectRegistrySettings } from "./ConnectRegistrySettings";
import { LibraryCheckoutPin } from "./LibraryCheckoutPin";
import { ProjectLibrary } from "./ProjectLibrary";
import { ProjectRegistry } from "./ProjectRegistry";

const alphaTeam: WsConnectMyTeam = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Alpha",
  archivedAt: null,
  legacyDefault: false,
  role: "admin",
};
const betaTeam: WsConnectMyTeam = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Beta",
  archivedAt: null,
  legacyDefault: false,
  role: "member",
};
const legacyTeam: WsConnectMyTeam = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Team",
  archivedAt: null,
  legacyDefault: true,
  role: "admin",
};

const packageId = "acme.kit" as LibraryPackageId;
const revA = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const revB = `sha256:${"b".repeat(64)}` as LibraryRevisionId;

function makeState(overrides: Partial<ConnectRegistryState> = {}): ConnectRegistryState {
  const teams = overrides.teams ?? [alphaTeam, betaTeam];
  const teamChoices = overrides.teamChoices ?? formatConnectRegistryTeamChoices(teams);
  const space = overrides.space ?? "private";
  const activeTeamChoice =
    overrides.activeTeamChoice !== undefined
      ? overrides.activeTeamChoice
      : (teamChoices.find((choice) => choice.scope === space) ?? null);
  const spaceDescriptor =
    overrides.spaceDescriptor ??
    describeConnectRegistrySpace({ space, teamChoices, activeTeamChoice });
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
    spaceDescriptor,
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
    packages: {
      items: [{ packageId, revisionCount: 2, latestPublishedAt: "2026-11-22T00:00:00.000Z" }],
      nextCursor: null,
    },
    revisions: {
      packageId,
      items: [
        {
          packageId,
          revisionId: revA,
          version: "2.0",
          name: "Kit",
          fileCount: 1,
          totalBytes: 12,
          sourceEnvironmentId: null,
          publishedAt: "2026-11-22T00:00:00.000Z",
          publisher: { userId: "44444444-4444-4444-8444-444444444444", username: "alice" },
        },
        {
          packageId,
          revisionId: revB,
          version: "1.0",
          name: "Kit",
          fileCount: 1,
          totalBytes: 12,
          sourceEnvironmentId: null,
          publishedAt: "2026-10-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    },
    projects: {
      items: [
        {
          projectId: "p1" as ConnectRegistryProjectId,
          name: "Site",
          gitReference: null,
          desiredSelection: [],
          revision: 1,
          createdAt: "2026-11-22T00:00:00.000Z",
          updatedAt: "2026-11-22T00:00:00.000Z",
          placements: [
            {
              environmentId: EnvironmentId.make("env-1"),
              localProjectId: ProjectId.make("local-1"),
              kind: "checkout",
              observation: null,
              revision: 1,
              linkedAt: "2026-11-22T00:00:00.000Z",
              updatedAt: "2026-11-22T00:00:00.000Z",
            },
          ],
        },
      ],
      nextCursor: null,
    },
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

let container: HTMLDivElement;
let root: Root;
let registry: AtomRegistry.AtomRegistry;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  registry = AtomRegistry.make();
  captured.menu = null;
  captured.menuRenders = 0;
  captured.publicationCalls = 0;
  captured.segmented = null;
  captured.buttons.clear();
  captured.workflowState = null;
  captured.workflow = null;
});

afterEach(() => {
  act(() => root.unmount());
  registry.dispose();
});

function renderPickerProps(state: ConnectRegistryState) {
  return {
    space: state.space,
    teamAvailable: state.teamAvailable,
    teamScopes: state.teamScopes,
    teamChoices: state.teamChoices,
    activeTeamChoice: state.activeTeamChoice,
    teamsStatus: state.teamsStatus,
  };
}

describe("Mobile ConnectRegistry team picker and settings", () => {
  it("renders a Menu with Private and each team's role when in multiple teams", () => {
    const onSelect = vi.fn<(space: ConnectRegistryScope) => void>();
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <RegistrySpacePicker {...renderPickerProps(makeState())} onSelect={onSelect} />
        </RegistryContext.Provider>,
      ),
    );

    expect(captured.segmented).toBeNull();
    expect(captured.menu?.actions).toEqual([
      { id: "private", title: "Private Library · Only you", state: "on" },
      {
        id: connectRegistryTeamScope(alphaTeam.id),
        title: `Team: ${isolateBidiText("Alpha")} · Team administrator`,
        state: "off",
      },
      {
        id: connectRegistryTeamScope(betaTeam.id),
        title: `Team: ${isolateBidiText("Beta")} · Member`,
        state: "off",
      },
    ]);

    act(() =>
      captured.menu?.onPressAction({
        nativeEvent: { event: connectRegistryTeamScope(betaTeam.id) },
      }),
    );
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(connectRegistryTeamScope(betaTeam.id));
  });

  it("keeps the two-way SegmentedControl with no extra chrome for one team and older relays", () => {
    const onSelect = vi.fn<(space: ConnectRegistryScope) => void>();
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <RegistrySpacePicker
            {...renderPickerProps(makeState({ teams: [legacyTeam], teamScopes: true }))}
            onSelect={onSelect}
          />
        </RegistryContext.Provider>,
      ),
    );

    const readSegmented = () => captured.segmented;
    expect(captured.menu).toBeNull();
    expect(readSegmented()?.options).toEqual([
      { value: "private", label: "Private Library" },
      { value: connectRegistryTeamScope(legacyTeam.id), label: "Team Library" },
    ]);

    captured.segmented = null;
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <RegistrySpacePicker
            {...renderPickerProps(makeState({ teams: [], teamScopes: false, teamAvailable: true }))}
            onSelect={onSelect}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(readSegmented()?.options).toEqual([
      { value: "private", label: "Private Library" },
      { value: "team", label: "Team Library" },
    ]);
  });

  it("shows publisher names and unknown, and disables admin controls for a team member", () => {
    captured.workflowState = makeState({
      space: connectRegistryTeamScope(betaTeam.id),
      activeTeam: betaTeam,
      canManage: false,
    });
    captured.workflow = {
      refresh: vi.fn(),
      selectSpace: vi.fn(),
      openPackage: vi.fn(),
      loadMorePackages: vi.fn(),
      loadMoreProjects: vi.fn(),
      loadMoreRevisions: vi.fn(),
      previewPull: vi.fn(),
      cancelPull: vi.fn(),
      confirmPull: vi.fn(),
      requestRemoval: vi.fn(),
      cancelRemoval: vi.fn(),
      confirmRemoval: vi.fn(),
    } as unknown as ConnectRegistryWorkflow;

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ConnectRegistrySettings />
        </RegistryContext.Provider>,
      ),
    );

    expect(container.textContent).toContain("Published by alice");
    expect(container.textContent).toContain("Published by unknown");
    expect(container.textContent).toContain(
      `You are a member of team ${isolateBidiText("Beta")}. Only team administrators can change projects and placements or remove published revisions.`,
    );
    expect(captured.buttons.get("Remove from registry")?.disabled).toBe(true);
    expect(captured.buttons.get("Unlink")?.disabled).toBe(true);
    expect(captured.buttons.get("Remove registry project")?.disabled).toBe(true);
    expect(captured.buttons.get("Review pull")?.disabled).toBe(false);

    // Opening a removal confirmation (panel-only state change) does not re-render the picker Menu.
    const menuRendersBefore = captured.menuRenders;
    captured.workflowState = {
      ...captured.workflowState,
      removal: { kind: "revision", packageId, revisionId: revA },
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ConnectRegistrySettings />
        </RegistryContext.Provider>,
      ),
    );
    expect(captured.menuRenders).toBe(menuRendersBefore);
  });

  it("hides the member notice in Private and shows it in a member team scope", () => {
    const privateState = makeState({ space: "private", activeTeam: null, canManage: true });
    act(() =>
      root.render(
        <RegistryManagementNotice
          ready
          canManage={privateState.canManage}
          spaceDescriptor={privateState.spaceDescriptor}
        />,
      ),
    );
    expect(container.textContent).toBe("");

    const memberState = makeState({
      space: connectRegistryTeamScope(betaTeam.id),
      activeTeam: betaTeam,
      canManage: false,
    });
    act(() =>
      root.render(
        <RegistryManagementNotice
          ready
          canManage={memberState.canManage}
          spaceDescriptor={memberState.spaceDescriptor}
        />,
      ),
    );
    expect(container.textContent).toContain(`You are a member of team ${isolateBidiText("Beta")}.`);
  });

  it("distinguishes a team named Private Library and disambiguates duplicate team names", () => {
    const spoofTeam: WsConnectMyTeam = {
      id: "aaaaaaaa-1111-4111-8111-111111111111",
      name: "Private Library",
      archivedAt: null,
      legacyDefault: false,
      role: "admin",
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <RegistrySpacePicker
            {...renderPickerProps(makeState({ teams: [spoofTeam], teamScopes: true }))}
            onSelect={vi.fn()}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(captured.segmented?.options).toEqual([
      { value: "private", label: "Private Library" },
      {
        value: connectRegistryTeamScope(spoofTeam.id),
        label: `Team: ${isolateBidiText("Private Library")}`,
      },
    ]);

    const duplicateTeams: ReadonlyArray<WsConnectMyTeam> = [
      alphaTeam,
      { ...betaTeam, name: "Alpha" },
      {
        id: "33333333-3333-4333-8333-333333333333",
        name: "Alpha · ID 111111",
        archivedAt: null,
        legacyDefault: false,
        role: "admin",
      },
    ];
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <RegistrySpacePicker
            {...renderPickerProps(makeState({ teams: duplicateTeams, teamScopes: true }))}
            onSelect={vi.fn()}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(captured.menu?.actions).toEqual([
      { id: "private", title: "Private Library · Only you", state: "on" },
      {
        id: connectRegistryTeamScope(alphaTeam.id),
        title: `Team: ${isolateBidiText("Alpha")} · ID 111111 · Team administrator`,
        state: "off",
      },
      {
        id: connectRegistryTeamScope(betaTeam.id),
        title: `Team: ${isolateBidiText("Alpha")} · ID 222222 · Member`,
        state: "off",
      },
      {
        id: connectRegistryTeamScope("33333333-3333-4333-8333-333333333333"),
        title: `Team: ${isolateBidiText("Alpha · ID 111111")} · ID 333333 · Team administrator`,
        state: "off",
      },
    ]);
  });

  it("includes the selected destination and role in the multi-team picker accessible name", () => {
    const renderScope = (space: ConnectRegistryScope) =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <RegistrySpacePicker {...renderPickerProps(makeState({ space }))} onSelect={vi.fn()} />
          </RegistryContext.Provider>,
        ),
      );

    renderScope("private");
    expect(captured.menu?.accessibilityLabel).toBe("Library space: Private Library · Only you");
    expect(
      container
        .querySelector("[data-accessibility-label]")
        ?.getAttribute("data-accessibility-label"),
    ).toBe("Library space: Private Library · Only you");

    renderScope(connectRegistryTeamScope(alphaTeam.id));
    expect(captured.menu?.accessibilityLabel).toBe(
      `Library space: Team: ${isolateBidiText("Alpha")} · Team administrator`,
    );

    renderScope(connectRegistryTeamScope(betaTeam.id));
    expect(captured.menu?.accessibilityLabel).toBe(
      `Library space: Team: ${isolateBidiText("Beta")} · Member`,
    );
  });

  it("shows a plain retry line when loading teams fails", () => {
    const onRetryTeams = vi.fn();
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <RegistrySpacePicker
            {...renderPickerProps(
              makeState({
                teamAvailable: false,
                teams: [],
                teamsStatus: "error",
              }),
            )}
            onSelect={vi.fn()}
            onRetryTeams={onRetryTeams}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("Could not load your teams");
    const retryButton = captured.buttons.get("Retry teams");
    expect(retryButton).toBeDefined();
    act(() => retryButton?.onPress());
    expect(onRetryTeams).toHaveBeenCalledOnce();
  });

  it("keeps the linked project selection list memoized while editing a draft name", () => {
    const entries = [{ packageId, revisionId: revA }] as const;
    const baseState = makeState({
      projects: {
        items: [
          {
            projectId: "p1" as ConnectRegistryProjectId,
            name: "Site",
            gitReference: null,
            desiredSelection: entries,
            revision: 1,
            createdAt: "2026-11-22T00:00:00.000Z",
            updatedAt: "2026-11-22T00:00:00.000Z",
            placements: [
              {
                environmentId: EnvironmentId.make("env-1"),
                localProjectId: ProjectId.make("local-1"),
                kind: "checkout",
                observation: null,
                revision: 1,
                linkedAt: "2026-11-22T00:00:00.000Z",
                updatedAt: "2026-11-22T00:00:00.000Z",
              },
            ],
          },
        ],
        nextCursor: null,
      },
      draft: {
        projectId: "p1" as ConnectRegistryProjectId,
        baseRevision: 1,
        name: "Site",
        git: { remote: "", ref: "", commit: "" },
        entries,
      },
    });
    captured.workflowState = baseState;
    captured.workflow = {
      refresh: vi.fn(),
      selectSpace: vi.fn(),
      retryTeams: vi.fn(),
      reportObservation: vi.fn(),
      beginEdit: vi.fn(),
      editDraft: vi.fn(),
      addDraftEntry: vi.fn(),
      removeDraftEntry: vi.fn(),
      cancelEdit: vi.fn(),
      saveDraft: vi.fn(),
      reloadDraft: vi.fn(),
      requestRemoval: vi.fn(),
      cancelRemoval: vi.fn(),
      confirmRemoval: vi.fn(),
    } as unknown as ConnectRegistryWorkflow;

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ProjectRegistry
            environmentId={EnvironmentId.make("env-1")}
            projectId={ProjectId.make("local-1")}
            connected
            savedEntries={[]}
            inspected={null}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(captured.publicationCalls).toBe(2);

    captured.publicationCalls = 0;
    captured.workflowState = {
      ...baseState,
      draft: { ...baseState.draft!, name: "Site QA" },
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ProjectRegistry
            environmentId={EnvironmentId.make("env-1")}
            projectId={ProjectId.make("local-1")}
            connected
            savedEntries={[]}
            inspected={null}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(captured.publicationCalls).toBe(0);
  });

  it("Round C P2-3: ConnectRegistrySettings gates seeding and handlers when enabled=false while keeping standalone default", () => {
    const betaScope = connectRegistryTeamScope(betaTeam.id);
    const selectSpace = vi.fn();
    const refresh = vi.fn();
    const retryTeams = vi.fn();
    const openPackage = vi.fn();
    captured.workflow = {
      selectSpace,
      refresh,
      retryTeams,
      openPackage,
      loadMorePackages: vi.fn(),
      loadMoreProjects: vi.fn(),
      loadMoreRevisions: vi.fn(),
      previewPull: vi.fn(),
      confirmPull: vi.fn(),
      cancelPull: vi.fn(),
      requestRemoval: vi.fn(),
      cancelRemoval: vi.fn(),
      confirmRemoval: vi.fn(),
    } as unknown as ConnectRegistryWorkflow;
    captured.workflowState = makeState({
      space: "private",
      packages: {
        items: [
          {
            packageId: "review-kit" as LibraryPackageId,
            revisionCount: 1,
            latestPublishedAt: "2026-11-22T00:00:00.000Z",
          },
        ],
        nextCursor: null,
      },
    });

    // Standalone consumer without enabled/initialScope does not seed a space and stays enabled
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ConnectRegistrySettings />
        </RegistryContext.Provider>,
      ),
    );
    expect(selectSpace).not.toHaveBeenCalled();
    expect(captured.buttons.get("Show revisions")?.disabled).toBe(false);

    // Suspended host (enabled=false) stops initialScope seeding AND stops handlers/controls
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ConnectRegistrySettings enabled={false} initialScope={betaScope} />
        </RegistryContext.Provider>,
      ),
    );
    expect(selectSpace).not.toHaveBeenCalled();
    expect(captured.buttons.get("Show revisions")?.disabled).toBe(true);
    act(() => captured.buttons.get("Refresh")?.onPress());
    act(() => captured.buttons.get("Show revisions")?.onPress());
    act(() => captured.menu?.onPressAction({ nativeEvent: { event: betaScope } }));
    expect(refresh).not.toHaveBeenCalled();
    expect(openPackage).not.toHaveBeenCalled();
    expect(selectSpace).not.toHaveBeenCalled();

    // Resuming (enabled=true) seeds the eligible named space exactly once and re-enables controls
    const renderEnabled = () =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <ConnectRegistrySettings enabled initialScope={betaScope} />
          </RegistryContext.Provider>,
        ),
      );
    renderEnabled();
    renderEnabled();
    expect(selectSpace).toHaveBeenCalledExactlyOnceWith(1, betaScope);
    expect(captured.buttons.get("Show revisions")?.disabled).toBe(false);
  });

  it("Round D P3-1: real Local widgets respect enabled=false without false disconnection and preserve omitted default", () => {
    captured.workflowState = makeState();
    captured.workflow = {} as ConnectRegistryWorkflow;
    const environmentId = EnvironmentId.make("env-1");
    const projectId = ProjectId.make("local-1");
    const renderLocal = (enabled?: boolean) =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <ProjectLibrary
              environmentId={environmentId}
              projectId={projectId}
              connected
              enabled={enabled}
            />
            <LibraryCheckoutPin
              environmentId={environmentId}
              projectId={projectId}
              connected
              enabled={enabled}
            />
          </RegistryContext.Provider>,
        ),
      );
    const controls = [
      "Refresh Library and selection",
      "Inspect checkout pin",
      "Author MCP package",
    ];
    renderLocal();
    expect(controls.map((name) => captured.buttons.get(name)?.disabled)).toEqual([
      false,
      false,
      false,
    ]);
    renderLocal(false);
    expect(controls.map((name) => captured.buttons.get(name)?.disabled)).toEqual([
      true,
      true,
      true,
    ]);
    expect(container.textContent).not.toContain("Environment disconnected");
    renderLocal(true);
    expect(controls.map((name) => captured.buttons.get(name)?.disabled)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("Round D P2-3: ConnectRegistrySettings applies the latest eligible initialScope once after resume", () => {
    const seed = vi.fn();
    captured.workflowState = makeState();
    captured.workflow = { selectSpace: seed } as unknown as ConnectRegistryWorkflow;
    const oldScope = connectRegistryTeamScope(alphaTeam.id);
    const latestScope = connectRegistryTeamScope(betaTeam.id);
    const render = (enabled: boolean, initialScope: ConnectRegistryScope) =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <ConnectRegistrySettings enabled={enabled} initialScope={initialScope} />
          </RegistryContext.Provider>,
        ),
      );
    render(false, oldScope);
    render(false, latestScope);
    expect(seed).not.toHaveBeenCalled();
    expect(captured.workflowOptions).toEqual({ enabled: false });
    render(true, latestScope);
    render(false, latestScope);
    render(true, latestScope);
    expect(seed).toHaveBeenCalledExactlyOnceWith(1, latestScope);
  });
});
