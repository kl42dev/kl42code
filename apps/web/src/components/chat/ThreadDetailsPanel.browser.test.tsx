import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  configLoaded: true,
  projects: [] as unknown[],
  captain: null as { promotedAt: string } | null,
  runThreads: [] as unknown[],
}));

vi.mock(import("~/state/threadRoster"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadRoster: (() =>
    state.captain === null
      ? null
      : {
          subagents: [],
          runThreads: state.runThreads,
          links: [],
          hiddenLinks: [],
          launchedFrom: null,
          note: null,
          activeSubagentCount: 0,
          activeLinkCount: 0,
        }) as never,
}));

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProject: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "project",
          environmentId: "environment",
          title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
          workspaceRoot: state.workspaceRoot,
          scripts: [],
        }) as never,
  useProjects: (() => state.projects) as never,
  useQuietThreadShell: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          pullRequests: state.pullRequests,
          captain: state.captain,
          runtime: null,
        }) as never,
  useServerConfigs: (() =>
    new Map(
      state.configLoaded
        ? [
            [
              EnvironmentId.make("environment"),
              {
                scratchWorkspaceRoot: SCRATCH_ROOT,
                environment: { capabilities: { pullRequests: true } },
                settings: { activePromptsEnabled: false },
              },
            ],
          ]
        : [],
    )) as never,
}));
// Neither folder is a repository, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: (() => notARepo) as never },
  };
});

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 27513,
  url: "https://github.com/pingdotgg/t3code/pull/27513",
  source: "manual",
  linkedAt: "2026-10-30T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
  projects?: unknown[];
  captainRuns?: number;
}) {
  state.captain = input.captainRuns === undefined ? null : { promotedAt: "2026-11-22T00:00:00Z" };
  state.runThreads = Array.from({ length: input.captainRuns ?? 0 }, (_, index) => ({
    target: { environmentId: "environment", threadId: `worker-${index}`, isLocal: true },
    title: `Worker ${index}`,
    status: "running",
    active: true,
  }));
  state.configLoaded = input.configLoaded ?? true;
  state.projects = input.projects ?? [];
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

function Panel({
  fixture,
  isServerThread = true,
  onOpenSkills,
  height = placement.height,
}: {
  fixture: ReturnType<typeof setup>;
  height?: number;
  isServerThread?: boolean;
  onOpenSkills?: () => void;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        registerTimeline: noop,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: { ...placement, height },
        detailsCardPlacement: { ...placement, height },
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        composerDraftTarget={threadRef}
        worktreePath={state.folder}
        isServerThread={isServerThread}
        {...(onOpenSkills ? { onOpenSkills } : {})}
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={false}
        envLocked
        availableEnvironments={[]}
        onEnvModeChange={noop}
        envMode="local"
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
      />
    </ChatCanvasContext>
  );
}

it("offers no git controls in a No project thread, but shows its linked pull request", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("shows a linked pull request in a folder that is not a git repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("keeps the previous estimate off the thread details meter when its live window is unknown", async () => {
  await using screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 50_000,
        maxTokens: 200_000,
        usedPercentage: 25,
        remainingTokens: 150_000,
        remainingPercentage: 75,
        updatedAt: "2026-01-01T00:00:00Z",
        autoCompactThreshold: 167_000,
        claudeLaunch: {
          launch: { state: "retained", modelSelection: null, thresholdTokens: null },
          thresholdTokens: null,
        },
      }}
    />,
  );
  await screen.getByLabelText("Context: 25% used").hover();
  await expect
    .element(page.getByText("Effective compaction threshold unknown", { exact: false }))
    .toBeVisible();
  await expect
    .element(page.getByText("Compacts automatically at about", { exact: false }))
    .not.toBeInTheDocument();
  expect(screen.container.querySelector('span[style*="83.5%"]')).toBeNull();
});

it("offers no Initialize Git before the server config says where No project lives", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    configLoaded: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("opens Project settings on the thread's own checkout, not a same-named project elsewhere", async () => {
  const plain = (environmentId: string) => ({
    id: "project",
    environmentId,
    title: "plain",
    workspaceRoot: "/work/plain",
    scripts: [],
    defaultModelSelection: null,
    createdAt: "2026-11-22T00:00:00.000Z",
    updatedAt: "2026-11-22T00:00:00.000Z",
  });
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    projects: [plain("elsewhere"), plain("environment")],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  const link = page.getByRole("link", { name: "Project settings for plain" });
  await expect.element(link).toBeVisible();
  const href = new URL(link.element().getAttribute("href")!, "http://localhost");
  expect(href.pathname).toBe("/settings/projects");
  expect(href.searchParams.get("machine")).toBe("environment");
  expect(href.searchParams.get("checkout")).toBe(
    derivePhysicalProjectKey({
      environmentId: threadRef.environmentId,
      workspaceRoot: "/work/plain",
    }),
  );
});

it.each([true, false])(
  "opens Skills from the panel with saved=%s, without a Labs capability",
  async (isServerThread) => {
    using fixture = setup({
      workspaceRoot: "/work/plain",
      folder: "/work/plain",
      configLoaded: false,
    });
    const open = vi.fn();
    await using _screen = await render(
      <Panel fixture={fixture} isServerThread={isServerThread} onOpenSkills={open} />,
    );
    await page.getByRole("button", { name: "Skills", exact: true }).click();
    expect(open).toHaveBeenCalledOnce();
  },
);

it("does not count a captain's threads toward the card's density", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    captainRuns: 12,
  });
  await using _screen = await render(<Panel fixture={fixture} height={340} />);
  await expect.element(page.getByText("Worker 0")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("keeps a captain's threads and activity toggle in the smallest card", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    captainRuns: 12,
  });
  await using _screen = await render(<Panel fixture={fixture} height={60} />);
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "essential");
  await expect.element(page.getByRole("button", { name: "Show captain activity" })).toBeVisible();
  await expect.element(page.getByText("Worker 0")).not.toBeInTheDocument();
  await page.getByRole("button", { name: /^Working/ }).click();
  await expect.element(page.getByText("Worker 0")).toBeVisible();
});
