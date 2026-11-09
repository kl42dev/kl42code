import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  type AgentSessionProjectCandidate,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Project = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
type CreateProjectInput = {
  environmentId: EnvironmentId;
  input: { projectId: ProjectId; workspaceRoot: string };
};
const state = vi.hoisted(() => ({
  selectedEnvironment: "primary",
  addedEnvironments: [] as string[],
  sessions: new Map<string, unknown>(),
  projects: null as unknown,
  providers: null as unknown,
  config: null as unknown,
  candidates: [] as AgentSessionProjectCandidate[],
  createProject: vi.fn(),
  importThreads: vi.fn(),
  refreshProviders: vi.fn(),
  completeOnboarding: vi.fn(),
  scan: vi.fn(),
  refreshScan: vi.fn(),
  waitForProject: vi.fn(),
}));

vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id),
    })) as never,
  };
});
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));
vi.mock(import("../../onboarding/firstRun"), async (original) => ({
  ...(await original()),
  completeOnboarding: state.completeOnboarding,
}));
vi.mock(import("../../state/environments"), async (original) => {
  const environment = (environmentId: string) => ({
    environmentId,
    label: environmentId,
    connection: { phase: "connected" },
    entry: { enabled: true, target: { _tag: "DirectConnectionTarget" } },
  });
  const primary = environment("primary");
  return {
    ...(await original()),
    usePrimaryEnvironment: (() => primary) as never,
    useEnvironments: (() => ({
      environments: [state.selectedEnvironment, ...state.addedEnvironments].map(environment),
    })) as never,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => state.providers) as never,
      configValueAtom: (() => state.config) as never,
      refreshProviders: "refreshProviders" as never,
    },
  };
});
vi.mock(import("../../state/entities"), async (original) => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    ...(await original()),
    useProjects: (() => useAtomValue(state.projects as Atom.Atom<Project[]>)) as never,
    readProjects: (() => appAtomRegistry.get(state.projects as Atom.Atom<Project[]>)) as never,
    waitForProject: ((ref: unknown) => state.waitForProject(ref)) as never,
  };
});
vi.mock(import("../../state/projects"), async (original) => ({
  ...(await original()),
  projectEnvironment: { create: "createProject" } as never,
}));
vi.mock(import("../../state/agentSessions"), async (original) => ({
  ...(await original()),
  agentSessionImport: "importThreads" as never,
}));
vi.mock(import("../../onboarding/useProjectScans"), async (original) => ({
  ...(await original()),
  useProjectScans: (ids: readonly EnvironmentId[]) =>
    ids.map((environmentId) => {
      state.scan({ environmentId });
      return {
        environmentId,
        data: { candidates: state.candidates, truncated: false } as never,
        isPending: false,
        error: null,
        refresh: state.refreshScan,
      };
    }),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: "createProject" | "importThreads" | "refreshProviders") =>
    state[command]) as never,
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import SessionImportDialog from "./SessionImportDialog";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");

function session(scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState {
  return {
    authenticated: true,
    scopes: [AuthOrchestrationReadScope, ...scopes],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
}

function sessionAtom(environmentId: EnvironmentId) {
  return state.sessions.get(environmentId) as Atom.Writable<SessionResult>;
}

function projectsAtom() {
  return state.projects as Atom.Writable<ReadonlyArray<Project>>;
}

function setGrant(environmentId: EnvironmentId, allowed: boolean) {
  appAtomRegistry.set(
    sessionAtom(environmentId),
    AsyncResult.success(session(allowed ? [AuthOrchestrationOperateScope] : [])),
  );
}

// Default selection only picks recently active projects, so pin "now".
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function candidate(path: string): AgentSessionProjectCandidate {
  return {
    path,
    title: path.split("/").at(-1)!,
    sources: ["codex"],
    threadCount: 10,
    lastActiveAt: new Date(NOW - 60_000).toISOString(),
    alreadyImported: false,
  };
}

function recordProject({ environmentId, input }: CreateProjectInput) {
  appAtomRegistry.set(projectsAtom(), [
    ...appAtomRegistry.get(projectsAtom()),
    { id: input.projectId, environmentId, workspaceRoot: input.workspaceRoot },
  ]);
  return AsyncResult.success(undefined);
}

// Resolves once the project reaches the mocked projects atom; the real helper's timeout is
// replaced per test with a rejection.
function waitForRecordedProject(ref: { environmentId: EnvironmentId; projectId: string }) {
  const find = () =>
    appAtomRegistry
      .get(projectsAtom())
      .find(
        (project) => project.id === ref.projectId && project.environmentId === ref.environmentId,
      );
  return new Promise<Project>((resolve) => {
    const current = find();
    if (current) return resolve(current);
    const unsubscribe = appAtomRegistry.subscribe(projectsAtom(), () => {
      const project = find();
      if (!project) return;
      unsubscribe();
      resolve(project);
    });
  });
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

// The mocked modules read `state`, so every test starts by replacing all of it.
// Returns the clock spy so each test can `using` it; the spy would otherwise outlive the test.
function setup() {
  const now = vi.spyOn(Date, "now").mockReturnValue(NOW);
  state.selectedEnvironment = "primary";
  state.addedEnvironments = [];
  state.sessions.clear();
  for (const id of [primaryId, remoteId]) {
    state.sessions.set(
      id,
      Atom.make<SessionResult>(AsyncResult.success(session([AuthOrchestrationOperateScope]))).pipe(
        Atom.keepAlive,
      ),
    );
  }
  state.projects = Atom.make<ReadonlyArray<Project>>([]).pipe(Atom.keepAlive);
  state.providers = Atom.make<ReadonlyArray<never>>([]).pipe(Atom.keepAlive);
  state.config = Atom.make(null).pipe(Atom.keepAlive);
  state.candidates = [candidate("/projects/first"), candidate("/projects/second")];
  state.createProject
    .mockReset()
    .mockImplementation(async (input: CreateProjectInput) => recordProject(input));
  state.importThreads
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ importedCount: 1, skippedCount: 0 }));
  state.refreshProviders.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.completeOnboarding.mockReset().mockResolvedValue(undefined);
  state.scan.mockReset();
  state.refreshScan.mockReset();
  state.waitForProject.mockReset().mockImplementation(waitForRecordedProject);
  return now;
}

it("imports into an existing project directly without completing onboarding, and can be reopened", async () => {
  using _now = setup();
  const existingId = ProjectId.make("existing-project");
  state.candidates = [
    {
      ...candidate("/projects/existing"),
      alreadyImported: true,
      projectId: existingId,
      sources: ["omp"],
    },
  ];
  appAtomRegistry.set(projectsAtom(), [
    { id: existingId, environmentId: primaryId, workspaceRoot: "/projects/existing" },
  ]);
  const onClose = vi.fn();
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SessionImportDialog onClose={onClose} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Import existing sessions", { exact: true })).toBeVisible();
  expect(state.refreshProviders).not.toHaveBeenCalled();
  await click("Import 1 project");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(state.createProject).not.toHaveBeenCalled();
  expect(state.importThreads).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: { projectId: existingId, expectedWorkspaceRoot: "/projects/existing" },
  });
  expect(state.completeOnboarding).not.toHaveBeenCalled();
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SessionImportDialog key="reopened" onClose={onClose} />
    </RegistryContext.Provider>,
  );
  await click("Import 1 project");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
  expect(state.importThreads).toHaveBeenCalledTimes(2);
  expect(state.createProject).not.toHaveBeenCalled();
  expect(state.completeOnboarding).not.toHaveBeenCalled();
});

it("lets repeat import choose the destination computer and cancel without setup changes", async () => {
  using _now = setup();
  state.addedEnvironments = ["remote"];
  state.candidates = [candidate("/projects/existing")];
  const onClose = vi.fn();
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SessionImportDialog onClose={onClose} />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("checkbox", { name: "primary", exact: true }).click();
  await click("Import 1 project");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(state.importThreads).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: remoteId }),
  );
  expect(state.importThreads).toHaveBeenCalledTimes(1);
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SessionImportDialog key="cancel" onClose={onClose} />
    </RegistryContext.Provider>,
  );
  await click("Cancel");
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(state.completeOnboarding).not.toHaveBeenCalled();
  expect(state.refreshProviders).not.toHaveBeenCalled();
});

it("keeps read-only computers out of repeat import", async () => {
  using _now = setup();
  setGrant(primaryId, false);
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SessionImportDialog onClose={vi.fn()} />
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("checkbox", { name: "primary (read only)" }))
    .toBeDisabled();
  expect(button("Import 0 projects").disabled).toBe(true);
  expect(state.scan).not.toHaveBeenCalled();
  expect(state.completeOnboarding).not.toHaveBeenCalled();
});
