import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  projects: [] as unknown[],
  guests: new Set<string>(),
}));

vi.mock("@effect/atom-react", async () => {
  const { appAtomRegistry } = await import("./atom-registry");
  return { useAtomValue: (atom: Atom.Atom<unknown>) => appAtomRegistry.get(atom) };
});
vi.mock("./atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("./presentation", () => ({
  connectedEnvironmentIdsAtom: Atom.make(["one", "two", "three", "old"]),
}));
vi.mock("./project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  }),
}));
vi.mock("./projects", () => ({
  environmentProjects: { projectsAtom: Atom.make(() => mocks.projects) },
  projectEnvironment: { update: "update" },
}));
vi.mock("./server", () => ({
  serverEnvironment: {
    configValueAtom: (id: string) =>
      Atom.make({ environment: { capabilities: { projectSnooze: id !== "old" } } }),
  },
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: (id: string) =>
      Atom.make(() =>
        AsyncResult.success({
          authenticated: true,
          scopes: ["orchestration:operate"],
          ...(mocks.guests.has(id) ? { teamHost: { profile: "trusted-operator" } } : {}),
        }),
      ),
  },
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: () => mocks.update }));

import { appAtomRegistry } from "./atom-registry";
import { projectSnoozeEnvironmentsAtom, useWakeProject } from "./use-wake-project";
import { environmentProjects } from "./projects";

const project = (environmentId: string, snoozedUntil: string | null) =>
  ({
    environmentId,
    id: `project-${environmentId}`,
    title: "Shared",
    workspaceRoot: `/work/${environmentId}`,
    archivedAt: null,
    snoozedUntil,
    repositoryIdentity: { canonicalKey: "github.com/example/shared" },
  }) as unknown as EnvironmentProject;

function setup(projects: ReadonlyArray<EnvironmentProject>, guests: ReadonlyArray<string> = []) {
  mocks.projects = [...projects];
  mocks.guests = new Set(guests);
  mocks.update.mockReset().mockResolvedValue({ _tag: "Success" });
  appAtomRegistry.refresh(environmentProjects.projectsAtom);
  appAtomRegistry.refresh(projectSnoozeEnvironmentsAtom);
}
const woken = () => mocks.update.mock.calls.map(([request]) => request.environmentId);

it("wakes the project where it is still snoozed and this connection may change it", async () => {
  const own = project("one", INDEFINITE_SNOOZE_UNTIL);
  setup([
    own,
    project("two", INDEFINITE_SNOOZE_UNTIL),
    // Already over: clearing it would only move its last wake.
    project("three", "2026-01-02T00:00:00.000Z"),
    project("old", INDEFINITE_SNOOZE_UNTIL),
    project("offline", INDEFINITE_SNOOZE_UNTIL),
  ]);
  await useWakeProject(own)!();
  expect(woken()).toEqual(["one", "two"]);
});

it("leaves out its own checkout when that snooze ran out before the press", async () => {
  const own = project("one", "2026-01-02T00:00:00.000Z");
  setup([own, project("two", INDEFINITE_SNOOZE_UNTIL)]);
  await useWakeProject(own)!();
  expect(woken()).toEqual(["two"]);
});

it("is not offered to a team host guest, whose host refuses project changes", () => {
  const own = project("one", INDEFINITE_SNOOZE_UNTIL);
  setup([own], ["one"]);
  expect(useWakeProject(own)).toBeNull();
});
