import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";
import {
  draftRouteIdentity,
  isDraftThreadRoute,
  isThreadRouteActiveInNavigationState,
  submittedThreadParams,
} from "./thread-route-state";

const requireNavigation = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { StackRouter, CommonActions, StackActions } = requireNavigation(
  "@react-navigation/routers",
) as {
  StackRouter: typeof import("@react-navigation/native").StackRouter;
  CommonActions: typeof import("@react-navigation/native").CommonActions;
  StackActions: typeof import("@react-navigation/native").StackActions;
};

describe("draft thread handoff", () => {
  it("submits in the existing route and stops suppressing the live thread selection", () => {
    const router = StackRouter({});
    const options = { routeNames: ["Home", "Thread"], routeParamList: {}, routeGetIdList: {} };
    const initial = router.getInitialState(options);
    const draft = router.getStateForAction(
      initial,
      CommonActions.navigate("Thread", { draft: { projectId: "project" } }),
      options,
    )!;
    if (!draft || draft.stale !== false) throw new Error("Draft route was not initialized");
    expect(isDraftThreadRoute(draft.routes.at(-1))).toBe(true);
    const submitted = router.getStateForAction(
      draft,
      CommonActions.setParams(submittedThreadParams("environment", "thread")),
      options,
    )!;
    expect(submitted.routes.map((route) => route.key)).toEqual(
      draft.routes.map((route) => route.key),
    );
    expect(submitted.index).toBe(draft.index);
    expect(submitted.routes.at(-1)?.params).toEqual({
      draft: undefined,
      environmentId: "environment",
      threadId: "thread",
    });
    expect(isDraftThreadRoute(submitted.routes.at(-1))).toBe(false);
  });
});

describe("missing shared-content project recovery", () => {
  it("replaces the stale draft before selecting the replacement project", () => {
    const router = StackRouter({});
    const options = {
      routeNames: ["Home", "Thread", "NewTaskProject"],
      routeParamList: {},
      routeGetIdList: {},
    };
    const initial = router.getInitialState(options);
    const staleDraft = router.getStateForAction(
      initial,
      CommonActions.navigate("Thread", {
        draft: { environmentId: "environment", projectId: "deleted", incomingShareId: "share" },
      }),
      options,
    )!;
    if (staleDraft.stale !== false) throw new Error("Draft route was not initialized");
    const picker = router.getStateForAction(
      staleDraft,
      StackActions.replace("NewTaskProject", { incomingShareId: "share" }),
      options,
    )!;
    if (picker.stale !== false) throw new Error("Project picker was not initialized");
    expect(picker.routes.some(isDraftThreadRoute)).toBe(false);
    expect(picker.routes.at(-1)?.params).toEqual({ incomingShareId: "share" });
    const recovered = router.getStateForAction(
      picker,
      CommonActions.navigate("Thread", {
        draft: { environmentId: "environment", projectId: "replacement", incomingShareId: "share" },
      }),
      options,
    )!;
    expect(recovered.routes.filter(isDraftThreadRoute)).toHaveLength(1);
    expect(recovered.routes.at(-1)?.params).toEqual({
      draft: { environmentId: "environment", projectId: "replacement", incomingShareId: "share" },
    });
  });
});

describe("draft route identity", () => {
  it("changes when a reused Thread route selects another draft or starts a new one", () => {
    const draft = { environmentId: "env", projectId: "project", draftId: "a" };
    expect(draftRouteIdentity(draft)).not.toBe(draftRouteIdentity({ ...draft, draftId: "b" }));
    expect(draftRouteIdentity(draft)).not.toBe(
      draftRouteIdentity({ ...draft, draftId: undefined }),
    );
    expect(draftRouteIdentity(draft)).not.toBe(
      draftRouteIdentity({ ...draft, projectId: "other" }),
    );
    expect(draftRouteIdentity(draft)).not.toBe(
      draftRouteIdentity({ ...draft, incomingShareId: "share" }),
    );
  });

  it("normalizes link parameters without resetting for display metadata", () => {
    expect(
      draftRouteIdentity({ environmentId: ["env"], projectId: ["project"], title: "Old" }),
    ).toBe(draftRouteIdentity({ environmentId: "env", projectId: "project", title: "New" }));
  });
});

it("starts a fresh controller for repeated new-task requests in the same project", () => {
  const project = { environmentId: "env", projectId: "project" };
  expect(draftRouteIdentity({ ...project, requestId: "first" })).not.toBe(
    draftRouteIdentity({ ...project, requestId: "second" }),
  );
});

describe("isThreadRouteActiveInNavigationState", () => {
  const home = { key: "Home-1", name: "Home" };
  const threadA = {
    key: "Thread-a",
    name: "Thread",
    params: { environmentId: "env", threadId: "a" },
  };
  const threadB = {
    key: "Thread-b",
    name: "Thread",
    params: { environmentId: "env", threadId: "b" },
  };

  it("keeps ownership on top, under sheets, and under same-thread views or fullscreen", () => {
    const current = { routeKey: threadA.key, threadKey: "env:a" };
    const keepingCases = [
      [home, threadA],
      [home, threadA, { key: "Sheet-1", name: "ThreadSettingsSheet", params: threadA.params }],
      [
        home,
        threadA,
        { key: "Git-1", name: "GitOverview", params: threadA.params },
        { key: "Git-2", name: "GitConfirm", params: threadA.params },
      ],
      [home, threadA, { key: "Linked-1", name: "LinkedThread", params: threadB.params }],
      [home, threadA, { key: "Files-1", name: "ThreadFiles", params: threadA.params }],
      [home, threadA, { key: "Term-1", name: "ThreadTerminal", params: threadA.params }],
      [home, threadA, { key: "Review-1", name: "ThreadReview", params: threadA.params }],
      [home, threadA, { key: "Full-a", name: "ThreadInspectorFullscreen", params: threadA.params }],
      [threadA],
    ] as const;

    for (const routes of keepingCases) {
      expect(
        isThreadRouteActiveInNavigationState({ index: routes.length - 1, routes }, current),
      ).toBe(true);
    }
  });

  it("releases ownership when another thread is pushed, replaced, fullscreened, or this route is popped", () => {
    const current = { routeKey: threadA.key, threadKey: "env:a" };
    const releasingCases = [
      [home, threadA, threadB],
      [home, threadB],
      [home],
      [home, threadA, { key: "Full-b", name: "ThreadInspectorFullscreen", params: threadB.params }],
      [home, threadA, { key: "Draft-1", name: "Thread", params: { draft: { projectId: "p" } } }],
      [home, threadA, { key: "PR-1", name: "PullRequest", params: {} }],
      [home, threadA, { key: "Settings-1", name: "SettingsEnvironments" }],
    ] as const;

    for (const routes of releasingCases) {
      expect(
        isThreadRouteActiveInNavigationState({ index: routes.length - 1, routes }, current),
      ).toBe(false);
    }
  });
});
