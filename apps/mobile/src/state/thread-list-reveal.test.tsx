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
  useDropRevealOnLayoutChange,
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

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const scroll = vi.fn();
  const onHidden = vi.fn();
  function List(props: {
    scope: TeamScope;
    rows: ReadonlyArray<{ readonly key: string }>;
    split: boolean;
    open: string;
  }) {
    const activeRoute = { routeKey: props.open, rowKey: props.open };
    useThreadListRevealTarget(props.rows, scroll, props.split, activeRoute, props.scope, onHidden);
    return null;
  }
  function Layout(props: Parameters<typeof List>[0]) {
    useDropRevealOnLayoutChange(props.split);
    return <List {...props} />;
  }
  const show = (
    covered: EnvironmentId,
    keys: ReadonlyArray<string>,
    { split = true, open = rowKey } = {},
  ) =>
    act(() =>
      root.render(
        <RegistryContext value={appAtomRegistry}>
          <Layout
            scope={{ team: null, includes: (id) => id === covered, settled: true }}
            rows={keys.map((key) => ({ key: `v2-thread:${key}` }))}
            split={split}
            open={open}
          />
        </RegistryContext>,
      ),
    );
  return {
    scroll,
    onHidden,
    show,
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("scrolls once for a request, before or after its thread opens", () => {
  using list = setup();
  const rows = ["studio:other", rowKey];
  requestThreadListReveal(rowKey);
  list.show(studio, rows);
  expect(list.scroll).toHaveBeenCalledExactlyOnceWith(1);

  act(() => requestThreadListReveal("studio:other"));
  list.show(studio, rows, { open: "studio:other" });
  expect(list.scroll).toHaveBeenCalledTimes(2);
  list.show(studio, rows);
  expect(list.scroll).toHaveBeenCalledTimes(3);
});

it("answers the newest request only, and none from another layout", () => {
  using list = setup();
  list.show(laptop, []);
  act(() => requestThreadListReveal("studio:other"));
  act(() => requestThreadListReveal(rowKey));
  list.show(studio, []);
  expect(list.onHidden).toHaveBeenCalledExactlyOnceWith(rowKey);

  // A phone shows no list beside the thread, so the request is still there when it unfolds.
  list.show(studio, [], { split: false });
  act(() => requestThreadListReveal(rowKey));
  list.show(studio, []);
  expect(list.onHidden).toHaveBeenCalledOnce();
});

it("shows the open thread again once the scope covers it and its row is back", () => {
  using list = setup();
  const { scroll, onHidden, show } = list;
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
