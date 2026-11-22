import { EnvironmentId, ThreadId, type VcsRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  refs: [] as VcsRef[],
  calls: [] as Array<{ command: string; input: unknown }>,
}));

vi.mock(
  import("./ui/toast"),
  () =>
    ({
      stackedThreadToast: (value: unknown) => value,
      toastManager: { add: () => undefined },
    }) as never,
);
vi.mock(
  import("../rightPanelStore"),
  () => ({ useRightPanelStore: { getState: () => ({ open: () => undefined }) } }) as never,
);
vi.mock(import("../localApi"), () => ({ readLocalApi: () => undefined }));
vi.mock(import("../state/entities"), () => ({
  useQuietThreadShell: (() => ({
    id: "thread",
    environmentId: "test",
    projectId: "project",
    branch: "main",
    worktreePath: null,
    runtime: null,
    pullRequests: [],
  })) as never,
  useProject: (() => ({ id: "project", workspaceRoot: "/repo" })) as never,
  readThreadShell: (() => null) as never,
}));
vi.mock(import("../state/projectClones"), () => ({ useProjectClone: () => null }));
vi.mock(import("../composerDraftStore"), async () => {
  const Schema = await import("effect/Schema");
  return {
    DraftId: Schema.String.pipe(Schema.brand("DraftId")),
    clearComposerDraftsEnvironment: () => undefined,
    useComposerDraftStore: ((select: (value: unknown) => unknown) =>
      select({ getDraftThreadByRef: () => null, setDraftThreadContext: () => undefined })) as never,
  };
});
vi.mock(import("../state/session"), () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../state/threads"), () => ({
  threadEnvironment: { stopSession: "stop", updateMetadata: "metadata" } as never,
}));
vi.mock(import("../state/vcs"), () => ({
  vcsEnvironment: {
    status: () => "status",
    listRefs: () => "refs",
    readRefs: "read-refs",
    refreshLocalStatusForPicker: "refresh-local",
    switchRef: "checkout",
    createRef: "create",
    refreshStatus: "refresh",
  } as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: ((command: string) => async (input: unknown) => {
    state.calls.push({ command, input });
    return {
      _tag: "Success",
      value:
        command === "read-refs"
          ? { refs: state.refs.map((ref) => ({ ...ref, current: true })), nextCursor: null }
          : undefined,
    };
  }) as never,
}));
vi.mock(import("../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: ((query: string) => ({
    data:
      query === "refs"
        ? { refs: state.refs }
        : { isRepo: true, refName: "main", workingTree: { rootPath: "/repo" } },
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("../state/queries"), () => ({
  usePaginatedBranches: (() => ({
    refs: state.refs,
    data: { nextCursor: null, totalCount: state.refs.length },
    isPending: false,
    isFetchingNextPage: false,
    refresh: () => undefined,
    loadNext: () => undefined,
  })) as never,
}));
vi.mock(import("../hooks/useSupportsMultiplePullRequests"), () => ({
  useSupportsMultiplePullRequests: () => false,
}));
vi.mock(import("../lib/openPullRequestLink"), () => ({ useOpenPrLink: () => () => false }));
vi.mock(import("./chat/composerEventScope"), () => ({
  useComposerMenuProps: () => ({
    "data-chat-composer-floating-layer": "true" as const,
    finalFocus: undefined,
  }),
}));
vi.mock(import("./chat/ThreadDetailsPrRows"), () => ({ ThreadDetailsThreadPrRows: () => <></> }));
vi.mock(import("./chat/ThreadDetailsIssueRows"), () => ({ ThreadDetailsIssueRows: () => <></> }));
vi.mock(import("./ThreadStatusIndicators"), () => ({
  useThreadDisplayedPullRequest: (() => ({
    currentLink: null,
    badge: null,
    pr: null,
    status: null,
    number: undefined,
  })) as never,
  resolveDisplayedThreadPr: (() => null) as never,
  ThreadPullRequestBadgeControl: () => null,
  prStatusIndicator: () => null,
  resolveThreadPullRequestBadge: () => null,
  useLinkedThreadPullRequest: () => null,
}));

import "~/index.css";
import { render } from "../../test/render";
import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";

function setup() {
  state.calls = [];
  state.refs = [
    {
      name: "detached @ abcdef0 (foo)",
      detachedHead: "abcdef0123456789",
      current: false,
      isDefault: false,
      worktreePath: "/worktrees/foo",
    },
  ];
}

it("attaches a detached worktree with a null branch after its label changes", async () => {
  setup();
  const selector = () => (
    <BranchToolbarBranchSelector
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("thread")}
      envLocked={false}
      startFromOrigin={false}
      onStartFromOriginChange={() => undefined}
      displayMode="panel"
    />
  );
  await using screen = await render(selector());
  await userEvent.click(screen.getByRole("combobox"));
  await expect.element(page.getByRole("option")).toBeVisible();
  state.refs = [
    { ...state.refs[0]!, name: "detached @ 1234567 (foo)", detachedHead: "1234567890abcdef" },
  ];
  await screen.rerender(selector());
  await expect.element(page.getByRole("option", { name: /detached @ 123/ })).toBeVisible();
  await userEvent.click(page.getByRole("option", { name: /detached @ 123/ }));
  await vi.waitFor(() =>
    expect(state.calls).toContainEqual({
      command: "metadata",
      input: {
        environmentId: "test",
        input: { threadId: "thread", branch: null, worktreePath: "/worktrees/foo" },
      },
    }),
  );
  expect(state.calls.some(({ command }) => command === "checkout" || command === "create")).toBe(
    false,
  );
});
