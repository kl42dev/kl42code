import { RegistryContext } from "@effect/atom-react";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { TeamScope } from "@t3tools/client-runtime/state/team-scope";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { makeRawThreadShell } from "../test-fixtures";
import { appAtomRegistry } from "./atom-registry";
import {
  clearFiltersHiding,
  requestThreadListReveal,
  useThreadListRevealTarget,
} from "./thread-list-reveal";

vi.mock("../features/threads/useSidebarRowThreadKey", () => ({
  useSidebarRowThreadKey: (key: string | null) => key,
}));

const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");
const thread = presentThreadShell(
  studio,
  makeRawThreadShell({ id: ThreadId.make("open"), projectId: ProjectId.make("api") }),
);
const rowKey = "studio:open";

it("shows the open thread again once the scope covers it and its row is back", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const scroll = vi.fn();
  const onHidden = vi.fn();
  const activeRoute = { routeKey: rowKey, rowKey };
  function Probe(props: { scope: TeamScope; rows: ReadonlyArray<{ readonly key: string }> }) {
    useThreadListRevealTarget(props.rows, scroll, true, activeRoute, props.scope, onHidden);
    return null;
  }
  const show = (covered: EnvironmentId, keys: ReadonlyArray<string>) =>
    act(() =>
      root.render(
        <RegistryContext value={appAtomRegistry}>
          <Probe
            scope={{ team: null, includes: (id) => id === covered, settled: true }}
            rows={keys.map((key) => ({ key: `v2-thread:${key}` }))}
          />
        </RegistryContext>,
      ),
    );

  show(studio, ["studio:other", rowKey]);
  expect(scroll).toHaveBeenCalledExactlyOnceWith(1);
  show(laptop, ["laptop:mine"]);
  act(() => requestThreadListReveal(rowKey));
  expect(onHidden).not.toHaveBeenCalled();

  // The scope switched, and a filter of the new scope still hides the row.
  show(studio, ["studio:other"]);
  expect(onHidden).toHaveBeenCalledExactlyOnceWith(rowKey);
  show(studio, [rowKey]);
  expect(scroll).toHaveBeenLastCalledWith(0);
  expect(scroll).toHaveBeenCalledTimes(2);
});

it.each([
  ["another machine", { selectedEnvironmentId: laptop }, ["environment"]],
  ["its own machine", { selectedEnvironmentId: studio }, []],
  [
    "another project",
    { selectedProjectRefs: [{ environmentId: studio, projectId: ProjectId.make("web") }] },
    ["project"],
  ],
  [
    "its own project",
    { selectedProjectRefs: [{ environmentId: studio, projectId: thread.projectId }] },
    [],
  ],
  ["another group", { focusedSidebarGroupId: "work" }, ["focus"]],
  ["Ungrouped", { focusedSidebarGroupId: "ungrouped" }, []],
])("clears the filters that hide a thread and keeps the others: %s", (_name, filters, cleared) => {
  const calls: string[] = [];
  clearFiltersHiding(thread, {
    selectedEnvironmentId: null,
    selectedProjectRefs: null,
    sidebarGroups: { groups: [{ id: "work", name: "Work" }], assignments: {} },
    focusedSidebarGroupId: null,
    ...filters,
    clearEnvironment: () => calls.push("environment"),
    clearProject: () => calls.push("project"),
    exitFocus: () => calls.push("focus"),
  });
  expect(calls).toEqual(cleared);
});
