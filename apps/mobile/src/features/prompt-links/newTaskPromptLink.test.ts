import type { NavigationState, PartialState } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  alert: vi.fn(),
  choose: vi.fn(),
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ type: "PUSH", name, params }) },
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: fixture.alert, choose: fixture.choose }));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { getRootState: () => undefined, dispatch: fixture.dispatch },
}));
vi.mock("../../state/atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../../state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) }, projectEnvironment: {} };
});
vi.mock("../../state/presentation", () => ({ readIsTeamShare: (id: string) => id === "share" }));
vi.mock("../../state/pull-requests", () => ({}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentServerConfigsAtom: Atom.make(new Map()) };
});
vi.mock("../../state/team-scope", () => ({
  readTeamScope: () => ({ team: null, includes: () => true, settled: true }),
}));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentThreadShells: { threadShellsAtom: Atom.make([]) } };
});
vi.mock("../../state/use-composer-drafts", () => ({}));
vi.mock("../../state/workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceStateAtom: Atom.make({ connectingEnvironments: [] }),
    workspaceConnections: {
      environmentsAtom: Atom.make([
        { environmentId: "share", connectionState: "connected" },
        { environmentId: "own-offline", connectionState: "offline" },
        { environmentId: "own", connectionState: "connected" },
      ]),
    },
  };
});
vi.mock("../threads/startMobileThread", () => ({}));
vi.mock("./prompt-link-actions", () => ({ showPromptLinkNotice: () => undefined }));

import { resolvePendingNewTaskPromptLink, takeNewTaskPromptLink } from "./newTaskPromptLink";

it("clones from a link only on a connected machine of the user's own", () => {
  const route = {
    key: "new",
    name: "NewTaskProject",
    params: { prompt: "Fix it", repo: "acme/app" },
  };
  const state = { key: "root", index: 0, routes: [route] };
  takeNewTaskPromptLink(state as PartialState<NavigationState>);
  resolvePendingNewTaskPromptLink(state as unknown as NavigationState);
  const buttons: ReadonlyArray<{ text: string; onPress?: () => void }> =
    fixture.alert.mock.calls[0]?.[2];
  buttons.find(({ text }) => text === "Clone")?.onPress?.();

  expect(fixture.choose).not.toHaveBeenCalled();
  expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      name: "AddProjectDestination",
      params: expect.objectContaining({ environmentId: EnvironmentId.make("own") }),
    }),
  );
});
