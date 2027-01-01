import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { inTeamScope } from "@t3tools/client-runtime/state/team-scope";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  setProject: vi.fn(),
  dispatch: vi.fn(),
  preventRemove: vi.fn(),
  goBack: vi.fn(),
  isFocused: true,
  attachments: [] as ReadonlyArray<{ readonly type: "image" | "file" }>,
}));

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, Pressable: "Pressable", View: "View" }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { navigate: (name: string) => ({ name }) },
  StackActions: {},
  useIsFocused: () => mocks.isFocused,
  useNavigation: () => ({ dispatch: mocks.dispatch, isFocused: () => mocks.isFocused }),
  usePreventRemove: mocks.preventRemove,
  useRoute: () => ({ key: "draft", name: "Thread" }),
}));
vi.mock("../../connection/runtime", async () => {
  const { TeamHostConnections } = await import("@t3tools/client-runtime/connection");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(TeamHostConnections, {
        account: Stream.succeed({ status: "pending" as const }),
        directory: Stream.never,
        list: Effect.never,
        open: () => Effect.die("unused"),
      }),
    ),
  };
});
vi.mock("../../connection/catalog", async () => {
  const { teamHostTarget } =
    await import("../../../../../packages/client-runtime/src/connection/teamHostTestFixtures.ts");
  const { Atom } = await import("effect/reactivity");
  const target = teamHostTarget({ teamId: "design" });
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map([[target.environmentId, { target }]]),
      }),
    },
  };
});
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.initial(true)).pipe(Atom.keepAlive),
    saveMobilePreferences: {},
  };
});
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useProjects: () => projects,
}));
vi.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => ({
    attachments: [],
    availableBranches: [],
    draftKey: null,
    environments: [],
    projectScopes: inTeamScope(useTeamScope(), projects).map((project) => ({
      key: project.id,
      title: project.title,
      projects: [project],
      projectRefs: [{ environmentId: project.environmentId, projectId: project.id }],
      representative: project,
    })),
    selectedProject: null,
    selectedProjectKey: null,
    setProject: mocks.setProject,
    submitting: false,
  }),
}));
vi.mock("../sharing/IncomingShareProvider", async () => {
  const { Atom } = await import("effect/reactivity");
  const no = Atom.make(false);
  return {
    incomingShareImports: { importedAtom: () => no, inFlightAtom: () => no },
    noHandedShareIdAtom: Atom.make(null),
    useIncomingShare: () => ({
      getShare: (id: string) => ({ id, attachments: mocks.attachments }),
      isLoading: false,
    }),
  };
});
vi.mock("../../state/use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return { composerContextImportsAtom: Atom.make({}), useComposerDraft: () => ({}) };
});
vi.mock("../../state/composer-attachment-uploads", async () => {
  const { Atom } = await import("effect/reactivity");
  return { composerAttachmentUploadsAtom: Atom.make({}) };
});
vi.mock("../../state/use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({}),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({}),
  useRemoteEnvironmentRuntime: () => null,
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/projectClones", () => ({ useProjectClone: () => null }));
vi.mock("../../state/projects", () => ({ projectEnvironment: {} }));
vi.mock("../../state/sourceControl", () => ({ sourceControlEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/thread-outbox", () => ({}));
vi.mock("../../state/sidebar-group-focus", () => ({}));
vi.mock("../../state/composerDraftOperations", () => ({}));
vi.mock("../../state/thread-list-reveal", () => ({}));
vi.mock("../../components/ComposerEditor", () => ({}));
vi.mock("../../components/ComposerToolbar", () => ({}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({}));
vi.mock("../../components/ui/AppBar", () => ({}));
vi.mock("../../components/ui/AppSymbol", () => ({}));
vi.mock("../../components/ui/AppText", () => ({}));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/ScreenScrollView", () => ({}));
vi.mock("../../native/NativeScrollViewMarker", () => ({}));
vi.mock("../connection/ConnectionStatusDot", () => ({}));
vi.mock("../connection/environmentStatusText", () => ({}));
vi.mock("../keyboard/hardwareKeyboardCommands", () => ({
  useHardwareKeyboardCommand: () => undefined,
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useWorkspaceBackNavigation: () => mocks.goBack,
}));
vi.mock("./DraftEnvironmentControl", () => ({}));
vi.mock("./DraftThreadHeader", () => ({}));
vi.mock("./ProjectCloneBanner", () => ({}));
vi.mock("./ThreadScreenHost", () => ({}));
vi.mock("./useRememberThreadProject", () => ({ useRememberThreadProject: () => undefined }));

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { readTeamScope, useTeamScope } from "../../state/team-scope";
import { NewTaskDraftScreen } from "./NewTaskDraftScreen";

const project = (environmentId: string, id: string) =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/${id}`,
  }) as EnvironmentProject;
const own = project("own-environment", "own");
const shared = project("shared-environment", "shared");
const projects = [own, shared];

it.each(["image", "file"] as const)(
  "leaves the project of a shared %s to the user and closes with the picker",
  (type) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    vi.clearAllMocks();
    mocks.attachments = [{ type }];
    const catalog = environmentCatalog.catalogValueAtom as unknown as Atom.Writable<object>;
    const withTeam = appAtomRegistry.get(catalog);
    appAtomRegistry.set(catalog, { isReady: true, entries: new Map() });
    appAtomRegistry.set(
      mobilePreferencesAtom as unknown as Atom.Writable<unknown>,
      AsyncResult.success({ sidebarTeamId: "design" }),
    );
    const root = createRoot(document.createElement("div"));
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    const render = (isFocused: boolean, routeAppeared = true) => {
      mocks.isFocused = isFocused;
      act(() =>
        root.render(
          <RegistryContext value={appAtomRegistry}>
            <NewTaskDraftScreen incomingShareId="share" routeAppeared={routeAppeared} />
          </RegistryContext>,
        ),
      );
    };
    // A share opened at launch: the picker waits until the draft's page is on screen, and in front.
    render(true, false);
    render(false);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    render(true);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({ name: "NewTaskProject" });

    render(false);
    act(() => appAtomRegistry.set(catalog, withTeam));
    expect(readTeamScope()).toMatchObject({ team: { id: "design" }, settled: true });
    expect(mocks.goBack).not.toHaveBeenCalled();
    render(true);
    expect(mocks.goBack).toHaveBeenCalledOnce();
    expect(mocks.preventRemove).toHaveBeenLastCalledWith(false, expect.any(Function));
    expect(mocks.setProject).not.toHaveBeenCalled();
  },
);

it.each(["image", "file"] as const)(
  "binds a shared %s to no project before the chosen team is read",
  (type) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    vi.clearAllMocks();
    mocks.attachments = [{ type }];
    const preferences = mobilePreferencesAtom as unknown as Atom.Writable<
      AsyncResult.AsyncResult<{ readonly sidebarTeamId: string }>
    >;
    appAtomRegistry.set(preferences, AsyncResult.initial(true));
    const root = createRoot(document.createElement("div"));
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <RegistryContext value={appAtomRegistry}>
          <NewTaskDraftScreen incomingShareId="share" routeAppeared />
        </RegistryContext>,
      ),
    );
    expect(readTeamScope().settled).toBe(false);
    expect(mocks.setProject).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    // Nothing is being imported yet, so the user can leave, such as for Settings.
    expect(mocks.preventRemove).toHaveBeenLastCalledWith(false, expect.any(Function));

    act(() => appAtomRegistry.set(preferences, AsyncResult.success({ sidebarTeamId: "design" })));
    expect(mocks.setProject).toHaveBeenCalledExactlyOnceWith(shared);
  },
);
