import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";
import {
  selectWorkspaceDetail,
  setNativelyPoppingWorkspaceRoute,
  threadOpenedFrom,
  workspaceDetailLinkAction,
  workspaceDetailRouter,
  type WorkspaceDetail,
} from "./workspace-detail-selection";

const require = NodeModule.createRequire(import.meta.url);
const requireFromNative = NodeModule.createRequire(
  require.resolve("@react-navigation/native/package.json"),
);
const requireFromCore = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
);
const { StackActions, StackRouter } = requireFromCore("@react-navigation/routers") as {
  readonly StackActions: typeof import("@react-navigation/native").StackActions;
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};

const base = StackRouter({});
const router = { ...base, ...workspaceDetailRouter(base) };
const options = {
  routeNames: [
    "Home",
    "Thread",
    "ThreadFiles",
    "Issue",
    "PullRequest",
    "PullRequestFile",
    "PullRequestReviewers",
    "Settings",
    "SettingsAppearance",
    "GitOverview",
  ],
  routeParamList: {},
  routeGetIdList: {},
};
type State = ReturnType<typeof base.getInitialState>;
type RouterAction = Parameters<typeof base.getStateForAction>[1];

const threadA = { name: "Thread", params: { environmentId: "env", threadId: "a" } } as const;
const threadB = { name: "Thread", params: { environmentId: "env", threadId: "b" } } as const;
const pullRequest = {
  name: "PullRequest",
  params: { environmentId: "env", projectId: "p", repository: "o/r", number: 1, host: "h" },
} as const;
const issue = {
  name: "Issue",
  params: {
    environmentId: "env",
    projectId: "p",
    tracker: "github",
    host: "h",
    scope: "o/r",
    issueKey: "1",
    url: "https://h/o/r/issues/1",
  },
} as const;

function apply(state: State, action: Parameters<typeof base.getStateForAction>[1]) {
  const next = router.getStateForAction(state, action, options);
  if (!next) throw new Error(`Router rejected ${action.type}`);
  // React Navigation rehydrates every state a router returns, as a stale RESET needs.
  return base.getRehydratedState(next as State, options);
}

function select(
  state: State,
  detail: WorkspaceDetail,
  sheet?: Parameters<typeof selectWorkspaceDetail>[1],
) {
  return apply(state, selectWorkspaceDetail(detail, sheet) as unknown as RouterAction);
}

function push(state: State, name: string, params?: object) {
  return apply(state, StackActions.push(name, params));
}

const home = () => base.getInitialState(options);
const page = (state: State) => ({
  names: state.routes.map((route) => route.name),
  index: state.index,
});

function expectKeptKeysToBePrefix(before: State, after: State) {
  const oldKeys = before.routes.map((route) => route.key);
  const keptKeys = after.routes.flatMap((route) =>
    oldKeys.includes(route.key) ? [route.key] : [],
  );
  expect(keptKeys).toEqual(oldKeys.slice(0, keptKeys.length));
}

describe("selectWorkspaceDetail", () => {
  it("swaps the open thread in place instead of pushing another", () => {
    const first = select(home(), threadA);
    const second = select(first, threadB);
    expect(page(second)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expect(second.routes[1]?.key).toBe(first.routes[1]?.key);
    expect(second.routes[1]?.params).toEqual(threadB.params);
  });

  it.each([
    ["a page drilled into from the thread", (state: State) => push(state, "ThreadFiles")],
    ["a linked thread", (state: State) => push(state, "Thread", threadB.params)],
    ["a pull request opened from the thread", (state: State) => push(state, "PullRequest")],
    ["a sheet", (state: State) => push(state, "GitOverview")],
  ])("leaves only the selection when %s is on top", (_, drillIn) => {
    const thread = select(home(), threadA);
    const stacked = drillIn(thread);
    const selected = select(stacked, threadA);
    expect(page(selected)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expect(selected.routes[1]?.key).toBe(thread.routes[1]?.key);
    expectKeptKeysToBePrefix(stacked, selected);
  });

  it.each([
    ["Thread above Issue", issue, threadB],
    ["Thread above PullRequest", pullRequest, threadB],
    ["Thread above Thread", threadA, threadB],
    ["PullRequest above Thread", threadA, pullRequest],
    ["Issue above Thread", threadA, issue],
  ] as const)(
    "keeps only a native-stack prefix when selecting a stacked %s",
    (_, parent, target) => {
      const stacked = push(select(home(), parent), target.name, target.params);
      const selected = select(stacked, target);

      expect(page(selected)).toEqual({ names: ["Home", target.name], index: 1 });
      expect(selected.routes[1]?.params).toEqual(target.params);
      expectKeptKeysToBePrefix(stacked, selected);
    },
  );

  it("does not keep a detail above an intervening Settings route", () => {
    const stacked = push(push(home(), "Settings"), "Thread", threadB.params);
    const selected = select(stacked, threadB);

    expect(page(selected)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expectKeptKeysToBePrefix(stacked, selected);
  });

  it("replaces another tab's page and Settings with the selection", () => {
    const settings = push(push(select(home(), threadA), "Settings"), "SettingsAppearance");
    const selected = select(settings, pullRequest);
    expect(page(selected)).toEqual({ names: ["Home", "PullRequest"], index: 1 });
    expect(selected.routes[0]?.key).toBe(settings.routes[0]?.key);
    expectKeptKeysToBePrefix(settings, selected);
  });

  it("puts Home under a cold-linked page and a sheet over the selection", () => {
    const cold = apply(home(), { type: "RESET", payload: { index: 0, routes: [pullRequest] } });
    const selected = select(cold, pullRequest, {
      name: "PullRequestReviewers",
      params: pullRequest.params,
    });
    expect(page(selected)).toEqual({
      names: ["Home", "PullRequest", "PullRequestReviewers"],
      index: 2,
    });
    expectKeptKeysToBePrefix(cold, selected);
  });

  it("never reuses the page native Back is popping", () => {
    const thread = select(home(), threadA);
    const stacked = push(thread, "Thread", threadB.params);
    for (const [state, target, poppingIndex] of [
      [thread, threadA, 1],
      [stacked, threadB, 2],
    ] as const) {
      setNativelyPoppingWorkspaceRoute(state.routes[poppingIndex]!.key);
      try {
        const selected = select(state, target);
        expect(page(selected)).toEqual({ names: ["Home", "Thread"], index: 1 });
        expect(selected.routes[1]?.key).not.toBe(state.routes[poppingIndex]!.key);
        expectKeptKeysToBePrefix(state, selected);
      } finally {
        setNativelyPoppingWorkspaceRoute(null);
      }
    }
  });
});

describe("threadOpenedFrom", () => {
  const openedFrom = (state: State) => threadOpenedFrom(state, state.routes[state.index]!.key);
  const draft = { draft: { draftId: "d", title: "t" } };

  it.each([
    ["Issue", "work-item"],
    ["PullRequest", "work-item"],
    ["PullRequestFile", "work-item"],
    ["Thread", "thread"],
    ["Settings", null],
  ])("tells a thread opened over %s", (below, expected) => {
    const opened = push(push(home(), below), "Thread", draft);
    expect(openedFrom(opened)).toBe(expected);
    // A page that takes the thread's place keeps what the thread was opened from below it.
    expect(openedFrom(apply(opened, StackActions.replace("Thread", threadA.params)))).toBe(
      expected,
    );
    expect(openedFrom(select(opened, threadB))).toBeNull();
  });

  it("is only about threads", () => {
    expect(openedFrom(push(push(home(), "Issue"), "PullRequest"))).toBeNull();
    expect(threadOpenedFrom(undefined, undefined)).toBeNull();
  });
});

describe("workspaceDetailLinkAction", () => {
  it("selects a linked thread or pull request, and leaves other links alone", () => {
    expect(workspaceDetailLinkAction({ routes: [{ name: "Home" }, threadA] })).toEqual(
      selectWorkspaceDetail(threadA),
    );
    expect(workspaceDetailLinkAction({ routes: [pullRequest] })).toEqual(
      selectWorkspaceDetail(pullRequest),
    );
    expect(
      workspaceDetailLinkAction({
        routes: [{ name: "Home" }, { name: "Settings" }, { name: "SettingsAppearance" }],
      }),
    ).toBeUndefined();
  });
});
