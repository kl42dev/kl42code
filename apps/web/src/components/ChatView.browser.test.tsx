import { startCounting, stopCounting } from "../../test/renderCounter";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { usePendingUserInputQuestionIndex } from "~/questionAttachments";
import {
  EnvironmentId,
  IssueTrackerKind,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  ThreadTasksError,
  TurnItemId,
  WS_METHODS,
  type DispatchGuardedRemoteComposerStopInput,
  type IssueDetail,
  type IssueRef,
  type OrchestrationV2TurnItem,
  type RemoteComposerStopFeedbackV1,
  type SubscribeRemoteComposerStopInput,
  type ThreadIssueLink,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { armFreshSession, disarmFreshSession } from "~/components/chat/freshSessionArms";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { openCommandPalette } from "~/commandPaletteBus";
import { dispatchCommandPalette } from "~/commandPaletteStore";
import { draftFanoutSelectionsAtom, draftSendState } from "~/components/chat/chatViewSend";
import { publishComposerDeliveryControl } from "~/components/chat/composerDeliveryControl";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { usePromptStashStore } from "~/promptStashStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentCatalog } from "~/connection/catalog";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { bindComposerStop } from "~/state/composerStop";
import { environmentThreadDetails } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  CODEX_PROVIDER,
  PROJECT_ID,
  answerAssetUrls,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  hasPendingAssetUrl,
  installFakeEnvironment,
  projectionOf,
  rejectPendingCommand,
  resetFakeEnvironmentSession,
  runningRun,
  threadWithHistory,
  threadWithQuestion,
  withRunningProviderTurn,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("~/components/chat/composerDeliveryControl"), { spy: true });

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: issueRef.key,
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: "https://linear.app/example/issue/WEB-124/keep-tabs-visible",
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    { ...linked, issues: [issue] },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    const savedIssue = isCompleted ? completed : issue;
    expect(input).toEqual({ ...issueRef, key: savedIssue.key, url: savedIssue.url });
    return Effect.succeed({
      ...savedIssue,
      title: isCompleted ? completed.title : liveTitle,
      author: { login: "sam", name: null, avatarUrl: null },
      state: isCompleted
        ? { category: "closed", closeReason: "completed", name: "Done" }
        : { category: "open", name: "Open" },
      createdAt: issue.linkedAt,
      updatedAt: issue.linkedAt,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 3,
      projectTitle: "render",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: false,
      },
      viewerPermissions: {
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      },
      states: [],
      viewer: null,
      body: "",
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${issue.title}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect(badge.element().querySelector("svg")).toHaveClass(/text-emerald-600/);
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("svg")).toHaveClass(/text-emerald-600/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(() => previewLink.element().dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id)));
  await expect
    .element(
      page.getByRole("region", { name: "Thread details" }).getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

it("a machine chip stashed in one thread restores with its machine in another", async () => {
  const other = threadWithHistory("thread-stash-restore", 1);
  const asking = threadWithQuestion("thread-stash-question", "Which file should change?");
  using _environment = installFakeEnvironment([other, asking]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stash-machine");
  const machine = environmentContextRecord(EnvironmentId.make("environment-build"), "Build box");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-stash-machine"),
  });
  drafts.setPrompt(draftId, "Deploy on ");
  drafts.addEnvironmentContexts(draftId, [machine]);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const pressStashShortcut = async () => {
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  };
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  // A draft can't stash until the shell snapshot lists its project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await pressStashShortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // An answer carries no machines, so an open question refuses the restore and keeps the entry.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${asking.id}` });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-restore.")).toBeVisible();
  await pressStashShortcut();

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, other.id))
      ?.environmentContexts,
  ).toEqual([machine]);
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftId)?.environmentContexts ?? [],
  ).toEqual([]);
});

it("a question that opens while a stashed file is checked keeps a machine stash", async () => {
  const thread = threadWithHistory("thread-stash-late-question", 1);
  const asking = threadWithQuestion("thread-stash-late-question", "Which file should change?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-late-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Deploy on ",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
    records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-late-question.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The question opens while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await answerAssetUrls();

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a failed image-only first send of a new thread keeps the new draft", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-image-only-interrupted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-image-only-interrupted"),
    });
  // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
});

it.each([
  ["one model", ["gpt-5.4"]],
  ["several models", ["gpt-5.4", "gpt-5.5"]],
])("a draft sent to %s links its issue only while the text has the URL", async (_, models) => {
  using _environment = installFakeEnvironment([], {
    capabilities: { requiredWorktreeBootstrap: true, threadLaunchIssues: true },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make(`draft-issue-${models.length}`);
  const threadId = ThreadId.make(`thread-issue-${models.length}`);
  const routeKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId));
  const issue = {
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "ENG",
    key: "ENG-7",
    url: "https://linear.app/acme/issue/ENG-7",
    displayKey: "ENG-7",
    title: "Fix the parser",
  };
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId,
    branch: "main",
    envMode: "worktree",
  });
  store.setDraftThreadContext(draftId, { issue });
  store.setPrompt(draftId, `Work on ENG-7\n${issue.url}`);
  appAtomRegistry.set(
    draftFanoutSelectionsAtom(routeKey),
    models.length === 1
      ? null
      : models.map((model) => ({
          instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
          model,
        })),
  );
  using launch = holdRpc<{ readonly initialIssues?: unknown }>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toMatchTextContent(/^Work on ENG-7/);
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // An earlier test's server config can still be cached.
  await act(() =>
    appAtomRegistry.refresh(
      serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
    ),
  );
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.environment
        .capabilities.requiredWorktreeBootstrap,
    ).toBe(true),
  );

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  const sentIssues = () => launch.calls.map((call) => call.initialIssues);
  await vi.waitFor(() => expect(sentIssues()).toEqual(models.map(() => [issue])));
  launch.release();

  // The refused text comes back; the draft is then used for something else.
  await expect.element(editor).toMatchTextContent(/^Work on ENG-7/);
  launch.calls.length = 0;
  // As "Allow retry" does for a model whose start was refused.
  draftSendState(routeKey).uncertainSubmissions.current.clear();
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("Update the changelog");
  await expect.element(editor).toHaveTextContent("Update the changelog");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sentIssues()).toEqual(models.map(() => undefined)));
});

it("opens the thread actions menu for an older settled thread the shell leaves out", async () => {
  const thread = { ...threadWithHistory("older-settled", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("older-settled: question 0")).toBeVisible();

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  // Without a bound the poll runs to the test deadline and reports a bare timeout.
  await expect
    .element(page.getByRole("menuitem", { name: "Rename thread" }), { timeout: 5_000 })
    .toBeVisible();
});

it("retains each thread's diff selection when returning from another thread or Settings", async () => {
  const a = threadWithHistory("diff-selection-a", 1);
  const b = threadWithHistory("diff-selection-b", 1);
  using _environment = installFakeEnvironment([a, b]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const aRef = scopeThreadRef(ENVIRONMENT_ID, a.id);
  const bRef = scopeThreadRef(ENVIRONMENT_ID, b.id);
  useRightPanelStore.getState().open(aRef, "diff");
  useRightPanelStore.getState().open(bRef, "diff");
  useDiffPanelStore.getState().selectBranchBaseRef(bRef, "origin/release");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${a.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  await act(() => useDiffPanelStore.getState().selectGitScope(aRef, "unstaged"));

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: b.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${b.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, bRef)).toEqual({
    kind: "branch",
    baseRef: "origin/release",
  });
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef)).toEqual({
    kind: "unstaged",
  });

  await act(() => useDiffPanelStore.getState().selectTurn(aRef, a.runs[0]!.id));
  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef),
  ).toMatchObject({
    kind: "turn",
    turnId: a.runs[0]!.id,
  });
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("selects the active composer's delivery mode from the palette and follows draft availability", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const thread = withRunningProviderTurn(threadWithHistory("palette-delivery", 1));
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1200, 800);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const editor = screen.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Send this next");
  await expect.element(screen.getByRole("button", { name: /^Delivery mode:/ })).toBeVisible();

  const publish = vi.mocked(publishComposerDeliveryControl);
  publish.mockClear();
  startCounting();
  await act(() => insertText("!"));
  const { components } = stopCounting();
  expect(editor.element().textContent).toContain("Send this next!");
  expect(components.ChatComposer).toBeGreaterThan(0);
  expect({
    actions: components.ComposerPrimaryActions ?? 0,
    publications: publish.mock.calls.length,
  }).toEqual({ actions: 0, publications: 0 });

  await act(() => openCommandPalette({ query: "delivery mode" }));
  const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
  const restart = page.getByText("Delivery mode: Interrupt and send", { exact: true });
  await expect.element(restart).toBeVisible();
  await userEvent.click(restart);
  await expect.element(searchInput).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Interrupt and send", exact: true }))
    .toBeVisible();

  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("/compact");
  await expect.element(screen.getByRole("button", { name: "Queue message" })).toBeVisible();
  await act(() => openCommandPalette({ query: "delivery mode" }));
  await expect.element(searchInput).toBeVisible();
  await expect.element(searchInput).toHaveFocus();
  expect(restart.query()).toBeNull();
  expect(page.getByText("Delivery mode: Queue", { exact: true }).query()).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(searchInput).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("Replace this run");
  await userEvent.click(screen.getByRole("button", { name: "Interrupt and send", exact: true }));
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
      expect.objectContaining({
        text: "Replace this run",
        dispatchMode: { type: "restart_active", targetRunId: thread.runs[0]!.id },
      }),
    ]),
  );
});

function withCommandApproval(name: string) {
  const baseline = withRunningProviderTurn(threadWithQuestion(name, "Allow command?"));
  return {
    ...baseline,
    items: baseline.items.map((item) =>
      item.type === "user_input_request"
        ? {
            ...item,
            type: "approval_request" as const,
            status: "waiting" as const,
            requestKind: "command" as const,
            prompt: "Run the command?",
          }
        : item,
    ),
    runtimeRequests:
      baseline.runtimeRequests?.map((request) => ({
        ...request,
        kind: "command" as const,
        responseCapability: {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("approval-session"),
        },
      })) ?? [],
  };
}

it("keeps a delivery override and ignores the alternate chord while an approval owns Send", async () => {
  const thread = withCommandApproval("delivery-approval");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const store = useComposerDraftStore.getState();
  store.setDeliveryMode(ref, "restart");
  using _draft = { [Symbol.dispose]: () => store.setDeliveryMode(ref, null) };
  await page.viewport(1200, 800);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByText("Run the command?", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByTestId("composer-editor"));
  await insertText("Use a read-only command instead");
  const redirect = screen.getByRole("button", { name: "Decline and redirect", exact: true });
  await expect.element(redirect).toBeEnabled();
  expect(screen.getByRole("button", { name: /^Delivery mode:/ }).query()).toBeNull();
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await userEvent.click(redirect, { modifiers: ["Control"] });
  expect(dispatchedCommands()).toEqual([]);
  expect(store.getComposerDraft(ref)?.deliveryMode).toBe("restart");
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "runtime-request.updated",
      payload: { ...thread.runtimeRequests[0]!, status: "resolved", decision: "accept" },
    }),
  );
  await expect
    .element(screen.getByRole("button", { name: "Delivery mode: Interrupt and send" }))
    .toBeVisible();
});

it.each(["visible", "held"] as const)(
  "keeps the draft when a %s approval arrives during web image preparation",
  async (visibility) => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const fixture = withCommandApproval(`image-approval-${visibility}`);
    const approval = fixture.runtimeRequests[0]!;
    const thread = {
      ...fixture,
      runtimeRequests: [{ ...approval, status: "resolved" as const }],
    };
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      followUpBehavior: "queue",
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1200, 800);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    // AppRoot brings its own router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    const editor = screen.getByTestId("composer-editor");
    using _timers = fakeTimers();
    await userEvent.click(editor);
    await insertText("Keep this next message");
    const queue = screen.getByRole("button", { name: "Queue message" });
    await expect.element(queue).toBeEnabled();
    const key = composerTargetKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
    using _images = { [Symbol.dispose]: () => cancelPreparingComposerImages(key) };
    await act(() =>
      addPreparingComposerImages(key, [
        {
          id: "preparing",
          name: "image.png",
          file: new File([PNG], "image.png", { type: "image/png" }),
          hidden: true,
        },
      ]),
    );
    if (visibility === "visible") await userEvent.click(queue);
    else await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
    await act(() =>
      emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: approval }),
    );
    const redirect = screen.getByRole("button", { name: "Decline and redirect" });
    if (visibility === "visible") {
      await expect.element(redirect).toBeVisible();
    } else {
      await expect
        .element(screen.getByRole("button", { name: /^Delivery mode:/ }))
        .not.toBeInTheDocument();
      expect(redirect.query()).toBeNull();
    }
    await act(() => removePreparingComposerImages(key, new Set(["preparing"])));

    expect(editor.element().textContent).toContain("Keep this next message");
    expect(
      dispatchedCommands().filter(
        (command) =>
          command.type === "message.dispatch" || command.type === "runtime-request.respond",
      ),
    ).toEqual([]);
    expect(
      page.getByText("The pending approval changed. Your message is still in the draft.").query(),
    ).not.toBeNull();
  },
);

it.each(["button", "shortcut"] as const)(
  "keeps the draft and recovers from a failed Stop via the %s",
  async (stop) => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const thread = withRunningProviderTurn(threadWithHistory(`stop-and-queue-${stop}`, 1));
    const keybindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "f8", command: "thread.stop" }]),
    );
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      holdCommand: (command) => command.type === "run.interrupt" || command.type === "thread.stop",
      keybindings,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      followUpBehavior: "restart",
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1200, 800);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    // AppRoot brings its own router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    if (stop === "shortcut") {
      await act(() =>
        appAtomRegistry.refresh(
          serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
        ),
      );
      await vi.waitFor(() =>
        expect(appAtomRegistry.get(primaryServerKeybindingsAtom)).toContainEqual(
          expect.objectContaining({ command: "thread.stop" }),
        ),
      );
    }
    const editor = screen.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("Retain this follow-up");
    if (stop === "button")
      await userEvent.click(screen.getByRole("button", { name: "Stop generation" }));
    else await userEvent.keyboard("{F8}");
    await expect.element(screen.getByRole("button", { name: "Queue message" })).toBeDisabled();
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    expect(editor.element().textContent).toContain("Retain this follow-up");
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );
    await act(() => rejectPendingCommand("Stop was rejected"));
    await expect.element(screen.getByText("Stop was rejected", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Stopping", exact: true }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Interrupt and send", exact: true }).element(),
    ).toBeEnabled();
    expect(editor.element().textContent).toContain("Retain this follow-up");
  },
);

it.each([
  ["composer", "composer", null, null],
  ["shortcut without composer", "shortcut", null, null],
  ["background", "background", null, null],
  ["held local_work", "composer", "local_work", "hold"],
  ["held local_work without composer", "shortcut", "local_work", "hold"],
  ["held unsupported", "background", "unsupported", "hold"],
  ["unsupported during a local send", "background", "unsupported", "send"],
  ["local_work dismissed before shortcut", "composer", "local_work", "shortcut"],
  ["local_work dismissed before background Stop", "composer", "local_work", "background"],
  ["unavailable composer press", "composer", null, "unavailable"],
  ["unavailable background press", "background", null, "unavailable"],
  ["ownership lost before press", "composer", null, "unowned"],
] as const)(
  "routes remote Stop through the shared controller from %s",
  async (name, source, refusal, followUp) => {
    const threadName = `remote-stop-${name.replaceAll(" ", "-")}`;
    const hasBackground = source === "background" || followUp === "background";
    const hasShortcut = source === "shortcut" || followUp === "shortcut" || followUp === "hold";
    const thread = threadWithHistory(threadName, 1);
    const other = threadWithHistory(`${threadName}-other`, 1);
    const run = thread.runs[0]!;
    const chunk = assistantItem(thread.id, run.id, "remote-stop-chunks", 3, "Chunk 0", true);
    const taskId = NodeId.make("remote-stop-child");
    const driver = ProviderDriverKind.make("codex");
    const peer = {
      environmentId: EnvironmentId.make("peer"),
      threadId: ThreadId.make("child"),
      label: "Remote environment",
    };
    const backgroundItem = {
      type: "subagent",
      id: TurnItemId.make("remote-stop-background"),
      threadId: thread.id,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 4,
      status: "running",
      title: "Remote background work",
      startedAt: null,
      completedAt: null,
      updatedAt: run.requestedAt,
      subagentId: taskId,
      origin: "app_owned",
      driver,
      providerInstanceId: run.providerInstanceId,
      childThreadId: null,
      remoteChild: peer,
      prompt: "Run remotely",
      result: null,
    } satisfies OrchestrationV2TurnItem;
    using _environment = installFakeEnvironment(
      [
        {
          ...thread,
          ...(source === "shortcut" ? { providerSubagentOf: other.id } : {}),
          items: [...thread.items, chunk, ...(hasBackground ? [backgroundItem] : [])],
          subagents: [
            {
              id: taskId,
              threadId: thread.id,
              runId: null,
              parentNodeId: NodeId.make("remote-stop-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: run.providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              remoteChild: peer,
              nativeTaskRef: null,
              prompt: "",
              title: null,
              model: null,
              status: "running",
              result: null,
              startedAt: run.startedAt,
              completedAt: null,
              updatedAt: run.requestedAt,
            },
          ],
        },
        other,
      ],
      {
        acceptCommands: true,
        holdCommand: (command) =>
          (followUp === "hold" && command.type === "thread.stop") ||
          (followUp === "send" && command.type === "message.dispatch"),
        capabilities: {
          remoteComposerStopReadV1: true,
          threadStop: hasBackground || refusal !== null,
        },
        ...(hasShortcut
          ? {
              keybindings: mergeWithDefaultKeybindings(
                compileResolvedKeybindingsConfig([{ key: "f8", command: "thread.stop" }]),
              ),
            }
          : {}),
      },
    );
    const reply = Promise.withResolvers<void>();
    const dispatch = vi.fn((_input: DispatchGuardedRemoteComposerStopInput) =>
      Effect.promise(() => reply.promise).pipe(
        Effect.andThen(
          refusal === "unsupported"
            ? Effect.fail(new ThreadTasksError({ reason: "unsupported" }))
            : Effect.succeed({ sequence: 1 }),
        ),
      ),
    );
    const feedback = vi.fn((input: SubscribeRemoteComposerStopInput) => {
      const outcome =
        refusal === "local_work"
          ? ({ presentationState: "unverified", reason: "local_work" } as const)
          : ({ presentationState: "confirmed", reason: "removed" } as const);
      return Stream.make({
        ...input,
        version: 1,
        audience: "ordinary",
        settled: true,
        presentationState: outcome.presentationState,
        entries: [outcome],
      } satisfies RemoteComposerStopFeedbackV1);
    });
    using _dispatch = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop,
      dispatch,
    );
    using _feedback = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop, feedback);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await page.viewport(1200, 800);
    await router.load();
    // AppRoot brings its own router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByText("Chunk 0")).toBeVisible();
    const controller = bindComposerStop(appAtomRegistry, threadRef, {
      client: "web",
      access: "direct",
    });
    await act(() =>
      appAtomRegistry.refresh(
        serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
      ),
    );
    await vi.waitFor(() => expect(controller.getSnapshot().handlesPress).toBe(true));
    if (hasShortcut) {
      await vi.waitFor(() =>
        expect(appAtomRegistry.get(primaryServerKeybindingsAtom)).toContainEqual(
          expect.objectContaining({ command: "thread.stop" }),
        ),
      );
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    const legacyStops = () =>
      dispatchedCommands().filter(
        (command) => command.type === "thread.stop" || command.type === "run.interrupt",
      );

    const stop = screen.getByRole("button", {
      name: source === "background" ? "Stop thread" : "Stop generation",
      exact: true,
    });
    const pendingStop = screen.getByRole("button", {
      name: source === "background" ? "Stopping..." : "Stopping",
      exact: true,
    });
    const pressStop = () =>
      source === "shortcut" ? userEvent.keyboard("{F8}") : userEvent.click(stop);
    if (source === "shortcut") {
      expect(screen.getByTestId("composer-editor").query()).toBeNull();
    } else {
      await expect.element(stop).toBeEnabled();
      if (name === "composer") {
        await act(() =>
          emitThreadEvent(thread.id, {
            type: "turn-item.updated",
            payload: { ...chunk, text: "Chunk 1" },
          }),
        );
        await expect.element(screen.getByText("Chunk 1")).toBeVisible();
        const before = controller.getSnapshot();
        startCounting();
        for (let index = 2; index <= 17; index++) {
          await act(() =>
            emitThreadEvent(thread.id, {
              type: "turn-item.updated",
              payload: { ...chunk, text: `Chunk ${index}` },
            }),
          );
        }
        await expect.element(screen.getByText("Chunk 17")).toBeVisible();
        const renders = stopCounting();
        expect(controller.getSnapshot()).toBe(before);
        expect(renders.components.ComposerPrimaryActions ?? 0).toBe(0);
        expect(dispatch).not.toHaveBeenCalled();
        expect(feedback).not.toHaveBeenCalled();
      }
    }
    if (followUp === "unavailable" || followUp === "unowned") {
      const button = stop.element() as HTMLButtonElement;
      const snapshot = controller.getSnapshot();
      using press = vi.spyOn(controller, "press").mockResolvedValueOnce({
        kind: "ignored",
        reason: "unavailable",
      });
      using _stale =
        followUp === "unowned"
          ? vi.spyOn(controller, "getSnapshot").mockReturnValueOnce({
              ...snapshot,
              action: { kind: "none", enabled: false, reason: "disconnected" },
              handlesPress: false,
            })
          : undefined;
      await act(() => button.click());
      const error =
        source === "background"
          ? "Failed to stop background work."
          : "Failed to interrupt the current turn.";
      expect(screen.getByText(error, { exact: true }).query()).toBeVisible();
      expect(press).toHaveBeenCalledTimes(followUp === "unowned" ? 0 : 1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(legacyStops()).toEqual([]);
      return;
    }
    await pressStop();
    await expect.element(screen.getByText("Stopping remote work…")).toBeVisible();
    if (source !== "shortcut") await expect.element(pendingStop).toBeDisabled();
    expect(legacyStops()).toEqual([]);
    await act(() => reply.resolve());
    if (refusal !== null) {
      const notice = screen.getByText(
        refusal === "local_work"
          ? "This thread also has local work. Press Stop again to stop it here."
          : "Stop could not be sent this way. Press Stop again.",
      );
      await expect.element(notice).toBeVisible();
      expect(legacyStops()).toEqual([]);
      if (followUp === "send") {
        await userEvent.click(screen.getByTestId("composer-editor"));
        await insertText("Start local work");
        await userEvent.click(screen.getByRole("button", { name: "Submit message", exact: true }));
        await vi.waitFor(() =>
          expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(
            true,
          ),
        );
        try {
          expect(controller.getSnapshot()).toMatchObject({
            phase: "settled",
            notice: "unsupported",
            handlesPress: true,
          });
          expect(stop.element()).toBeDisabled();
        } finally {
          await act(() => rejectPendingCommand("Send was rejected"));
        }
        return;
      }
      if (followUp !== "hold") {
        await userEvent.click(screen.getByRole("button", { name: "Dismiss Stop result" }));
        await expect.element(notice).not.toBeInTheDocument();
        expect(stop.query()).toBeEnabled();
        if (followUp === "shortcut") await userEvent.keyboard("{F8}");
        else
          await userEvent.click(screen.getByRole("button", { name: "Stop thread", exact: true }));
        await expect.element(notice).toBeVisible();
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(legacyStops()).toEqual([]);
        return;
      }

      await pressStop();
      await vi.waitFor(() =>
        expect(legacyStops()).toEqual([
          expect.objectContaining({ type: "thread.stop", threadId: thread.id }),
        ]),
      );
      try {
        expect(controller.getSnapshot()).toMatchObject({
          phase: "pending",
          handlesPress: true,
          feedback: { headline: "unverified" },
          notice: refusal,
        });
        await expect.element(notice).toBeVisible();
        if (source !== "shortcut") {
          await expect.element(pendingStop).toBeDisabled();
          await act(() => (pendingStop.element() as HTMLButtonElement).click());
        }
        await userEvent.keyboard("{F8}");
      } finally {
        await act(() => rejectPendingCommand("Stop was rejected"));
      }
      await expect.element(screen.getByText("Stop was rejected", { exact: true })).toBeVisible();
      await expect.element(notice).toBeVisible();
      if (source !== "shortcut") await expect.element(stop).toBeEnabled();
      expect(legacyStops()).toHaveLength(1);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(feedback).toHaveBeenCalledTimes(refusal === "local_work" ? 1 : 0);
      return;
    }
    const confirmed = screen.getByText("Remote Stop confirmed");
    await expect.element(confirmed).toBeVisible();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: dispatch.mock.calls[0]![0].commandId }),
    );
    await page.viewport(420, 800);
    await expect.element(confirmed).toBeVisible();
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
      }),
    );
    await expect.element(screen.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
    expect(confirmed.query()).toBeNull();
    expect(controller.getSnapshot().feedback).toBeNull();
  },
);

it("opening a thread or returning to the window on a touch tablet does not focus the composer", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const first = threadWithHistory("thread-29469-a", 1);
  const second = threadWithHistory("thread-29469-b", 1);
  using _environment = installFakeEnvironment([first, second]);
  // iPad Pro 11 in landscape: the desktop layout, above max-sm.
  await page.viewport(1194, 834);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  // Fake frames hold the next thread entry's focus frame until the test advances it.
  using _timers = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  vi.advanceTimersToNextFrame();
  // Focusing the editor raises the on-screen keyboard, which shrinks the page on iPadOS.
  expect(document.activeElement).not.toBe(composer.element());

  // ChatView waits two frames after window focus before refocusing the composer.
  window.dispatchEvent(new FocusEvent("focus"));
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).not.toBe(composer.element());
});

it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  await cdp().send("HeapProfiler.collectGarbage");

  // The thread keeps its latest structure, and the timeline may remember the one before it.
  const kept = shown.slice(0, -2).flatMap((structure, round) => (structure.deref() ? [round] : []));
  expect(kept).toEqual([]);
});

it("opens the Agent surface from the panel menu, command palette, and a configured shortcut", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("agent-panel", 1);
  using _environment = installFakeEnvironment([thread], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "ctrl+shift+g", command: "rightPanel.openAgent" }]),
    ),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await act(() =>
    appAtomRegistry.refresh(
      serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
    ),
  );
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(primaryServerKeybindingsAtom)).toContainEqual(
      expect.objectContaining({
        command: "rightPanel.openAgent",
        shortcut: expect.objectContaining({ ctrlKey: true, shiftKey: true, key: "g" }),
      }),
    ),
  );

  await page.getByRole("button", { name: "Toggle right panel", exact: true }).click();
  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: "Agent", exact: true }).click();

  const panel = page.getByRole("heading", { name: "Session", exact: true });
  await expect.element(panel).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Context", exact: true })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Stats", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Compact now" })).not.toBeInTheDocument();

  const close = page.getByRole("button", { name: "Close Agent", exact: true });
  await close.click();
  await expect.element(panel).not.toBeInTheDocument();

  await act(() => dispatchCommandPalette({ _tag: "SetOpen", open: true }));
  await page.getByPlaceholder("Search commands, projects, and threads...").fill("Open agent panel");
  await page.getByText("Open agent panel", { exact: true }).click();
  await expect.element(panel).toBeVisible();
  await close.click();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("{Control>}{Shift>}g{/Shift}{/Control}");
  await expect.element(panel).toBeVisible();
});

it("uses the compaction capability when the command catalog is empty", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("agent-compaction", 1);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const key = scopedThreadKey(ref);
  using _environment = installFakeEnvironment([thread], {
    providers: [
      {
        ...CODEX_PROVIDER,
        capabilities: { context: { manualCompaction: true } },
        slashCommands: [],
      },
    ],
    acceptCommands: true,
  });
  using _freshSession = { [Symbol.dispose]: () => disarmFreshSession(key) };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await act(() =>
    appAtomRegistry.refresh(
      serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
    ),
  );
  await vi.waitFor(() =>
    expect(
      appAtomRegistry
        .get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))
        ?.providers.find(({ instanceId }) => instanceId === CODEX_PROVIDER.instanceId)?.capabilities
        ?.context?.manualCompaction,
    ).toBe(true),
  );
  await act(() => useRightPanelStore.getState().open(ref, "agent"));
  const compact = page.getByRole("button", { name: "Compact now" });
  await expect.element(compact).toBeEnabled();

  await act(() => armFreshSession(key));
  await expect.element(compact).toBeDisabled();
  await act(() => disarmFreshSession(key));
  await expect.element(compact).toBeEnabled();

  const queued = {
    ...runningRun(thread.id, "agent-compaction-queued", 2, "queued-message"),
    status: "queued" as const,
    queueHeld: false,
  };
  await act(() => emitThreadEvent(thread.id, { type: "run.created", payload: queued }));
  await expect.element(compact).toBeDisabled();
  await act(() =>
    emitThreadEvent(thread.id, {
      type: "run.updated",
      payload: { ...queued, status: "cancelled" },
    }),
  );
  await expect.element(compact).toBeEnabled();

  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("Draft to keep");
  await compact.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ threadId: thread.id, type: "message.dispatch", text: "/compact" }),
    ),
  );
  expect(editor.element().textContent).toContain("Draft to keep");
});

it("opens and closes the read-only Agent view on a linked thread", async () => {
  await page.viewport(1280, 800);
  const parent = threadWithHistory("agent-proxy-parent", 1);
  const linked = threadWithHistory("agent-proxy", 1);
  using _environment = installFakeEnvironment([parent]);
  using _proxy = answerRpc(WS_METHODS.peerLinksSubscribeThread, () =>
    Stream.concat(
      Stream.make(
        {
          kind: "snapshot" as const,
          snapshotSequence: 1,
          projection: { ...projectionOf(linked), usageTotals: { inputTokens: 123 } },
        },
        { kind: "synchronized" as const },
      ),
      Stream.never,
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  await act(() =>
    useRightPanelStore.getState().openLinkedThread(scopeThreadRef(ENVIRONMENT_ID, parent.id), {
      viaEnvironmentId: ENVIRONMENT_ID,
      environmentId: EnvironmentId.make("agent-peer"),
      threadId: linked.id,
      label: "Linked Studio",
      title: null,
    }),
  );
  const answer = page.getByText(`Answer 0 for ${linked.id}.`);
  await expect.element(answer).toBeVisible();
  await page.getByRole("button", { name: "Open agent panel" }).click();
  await expect.element(page.getByRole("cell", { name: "123", exact: true })).toBeVisible();
  await expect.element(page.getByText(/provider account and usage limits/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Compact now" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Close agent panel" }).click();
  await expect.element(answer).toBeVisible();
});

it("a shortcut conditioned on rightPanelOpen sees the thread's open right panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-panel-shortcut", 1);
  using _environment = installFakeEnvironment([thread], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "ctrl+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
        { key: "ctrl+t", command: "rightPanel.toggle", when: "!rightPanelOpen" },
      ]),
    ),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await act(() =>
    appAtomRegistry.refresh(
      serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
    ),
  );
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(primaryServerKeybindingsAtom)).toContainEqual(
      expect.objectContaining({
        command: "rightPanel.new",
        shortcut: expect.objectContaining({ ctrlKey: true, key: "t" }),
      }),
    ),
  );
  const composer = page.getByTestId("composer-editor");
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await composer.click();
  await userEvent.keyboard("{Control>}t{/Control}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("selecting a side-chat tab focuses that side chat's composer", async () => {
  const parent = threadWithHistory("focus-parent", 1);
  // The shell loaded by the file's first test stays; a family read serves side chats added later.
  const sideChat = (name: string) => ({
    ...threadWithHistory(name, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  });
  const side = sideChat("focus-side");
  const otherSide = sideChat("focus-other-side");
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, otherSide]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, otherSide.id);
  useRightPanelStore.getState().openThread(parentRef, side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const mainEditor = screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(sideEditor).toBeVisible();
  await userEvent.click(mainEditor);
  await userEvent.keyboard("main draft");

  await userEvent.click(screen.getByRole("button", { name: otherSide.title, exact: true }));
  const otherEditor = screen.getByRole("textbox", {
    name: `Message ${otherSide.title}`,
    exact: true,
  });
  await expect.element(otherEditor).toHaveFocus();
  await userEvent.keyboard("other draft");
  await expect.element(otherEditor).toHaveTextContent("other draft");

  await userEvent.click(screen.getByRole("button", { name: side.title, exact: true }));
  await expect.element(sideEditor).toHaveFocus();
  await expect.element(mainEditor).toHaveTextContent("main draft");
});

it("a subagent tab shows its read-only bar under no header of its own", async () => {
  const parent = threadWithHistory("subagent-parent", 1);
  const subagent = {
    ...threadWithHistory("subagent-child", 1),
    providerSubagentOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, subagent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, subagent.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const pane = screen.getByTestId("side-thread-pane");
  // No header of its own: the tab names it, and only a side chat has actions to put in one.
  await expect.element(pane.getByRole("heading", { name: subagent.title })).not.toBeInTheDocument();
  await expect.element(pane.getByText("Runs on its own")).toBeVisible();
  await expect.element(pane.getByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${subagent.title}`, exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true }))
    .toBeVisible();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("selects a non-first pending request on Respond and opens linked-only children via authorized peer links from direct and linked Tasks (P2-3)", async () => {
  await page.viewport(1280, 800);
  const baseThread = threadWithQuestion("tasks-p23", "First question?");
  const secondBase = threadWithQuestion("tasks-p23-second", "Second question?");
  const firstRequest = baseThread.runtimeRequests![0]!;
  const secondRequest = secondBase.runtimeRequests![0]!;
  const secondRequestId = secondRequest.id;
  const firstQuestionItem = baseThread.items.find((item) => item.type === "user_input_request");
  const secondBaseQuestionItem = secondBase.items.find(
    (item) => item.type === "user_input_request",
  );
  if (
    !firstQuestionItem ||
    firstQuestionItem.type !== "user_input_request" ||
    !secondBaseQuestionItem ||
    secondBaseQuestionItem.type !== "user_input_request"
  ) {
    throw new Error("missing question items");
  }
  const secondQuestionItem = {
    ...secondBaseQuestionItem,
    threadId: firstQuestionItem.threadId,
    runId: firstQuestionItem.runId,
    sequence: 3,
  };
  const thread = {
    ...baseThread,
    items: [...baseThread.items, secondQuestionItem],
    runtimeRequests: [firstRequest, secondRequest],
  };
  const peerEnv = EnvironmentId.make("linked-only-peer");
  const linkedChild = threadWithHistory("linked-child-p23", 1);
  const linkedGrandchild = threadWithHistory("linked-grandchild-p23", 1);
  const epoch = "e".repeat(64);
  const directTasksFrames: ReadonlyArray<ThreadTasksFrameV1> = [
    {
      version: 1,
      epoch,
      revision: 1,
      kind: "reset",
      ownerAvailability: "complete",
      totalCount: 2,
    },
    {
      version: 1,
      epoch,
      revision: 1,
      kind: "rows",
      index: 0,
      entries: [
        {
          kind: "row",
          row: {
            key: "1".repeat(64),
            kind: "request",
            request: "question",
            title: "Second question row",
            control: { kind: "readOnly", reason: "awaiting_input" },
            navigation: { kind: "request", requestId: secondRequestId },
          },
        },
        {
          kind: "row",
          row: {
            key: "2".repeat(64),
            kind: "child",
            status: "active",
            title: "Linked peer child",
            control: { kind: "readOnly", reason: "read_only" },
            navigation: { kind: "thread", environmentId: peerEnv, threadId: linkedChild.id },
          },
        },
      ],
    },
    {
      version: 1,
      epoch,
      revision: 1,
      kind: "ready",
      totalCount: 2,
      finalChunkIndex: 0,
    },
  ];
  const linkedTasksFrames: ReadonlyArray<ThreadTasksFrameV1> = [
    {
      version: 1,
      epoch: "f".repeat(64),
      revision: 1,
      kind: "reset",
      ownerAvailability: "complete",
      totalCount: 1,
    },
    {
      version: 1,
      epoch: "f".repeat(64),
      revision: 1,
      kind: "rows",
      index: 0,
      entries: [
        {
          kind: "row",
          row: {
            key: "3".repeat(64),
            kind: "child",
            status: "active",
            title: "Linked peer grandchild",
            control: { kind: "readOnly", reason: "read_only" },
            navigation: { kind: "thread", environmentId: peerEnv, threadId: linkedGrandchild.id },
          },
        },
      ],
    },
    {
      version: 1,
      epoch: "f".repeat(64),
      revision: 1,
      kind: "ready",
      totalCount: 1,
      finalChunkIndex: 0,
    },
  ];

  using _environment = installFakeEnvironment([thread], {
    capabilities: {
      peerLinks: true,
      threadTasksV1: true,
      peerThreadTasksRelayV1: true,
    },
  });
  using _peerNames = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({
      links: [{ environmentId: peerEnv, label: "Build Host" }],
    }),
  );
  using _directTasks = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks, () =>
    Stream.concat(Stream.fromIterable(directTasksFrames), Stream.never),
  );
  using _linkedThread = answerRpc(
    WS_METHODS.peerLinksSubscribeThread,
    (input: { readonly threadId: ThreadId }) => {
      const target = input.threadId === linkedGrandchild.id ? linkedGrandchild : linkedChild;
      return Stream.concat(
        Stream.make(
          {
            kind: "snapshot" as const,
            snapshotSequence: 1,
            projection: projectionOf(target),
          },
          { kind: "synchronized" as const },
        ),
        Stream.never,
      );
    },
  );
  using _linkedTasks = answerRpc(WS_METHODS.peerLinksSubscribeThreadTasks, () =>
    Stream.concat(Stream.fromIterable(linkedTasksFrames), Stream.never),
  );

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  // Trigger a fresh socket session and config refresh when earlier tests in this file already held a session.
  await resetFakeEnvironmentSession();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID, {
    reportFailure: false,
  });
  await act(() =>
    appAtomRegistry.refresh(
      serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
    ),
  );
  await vi.waitFor(() => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID));
    expect(config?.environment.capabilities.threadTasksV1).toBe(true);
    expect(config?.environment.capabilities.peerLinks).toBe(true);
  });

  // Initially the first pending question is active in the composer.
  await expect.element(screen.getByText("First question?")).toBeVisible();

  // Open the Agent panel (Tasks) and click Respond on the SECOND pending request.
  await act(() => {
    useRightPanelStore
      .getState()
      .openAgentSection(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tasks");
  });
  await expect.element(screen.getByText("Second question row")).toBeVisible();
  await screen.getByRole("button", { name: "Respond", exact: true }).click();

  // The second pending request MUST now be active and focused!
  await expect.element(screen.getByText("Second question?")).toBeVisible();
  await vi.waitFor(() => {
    const active = document.activeElement;
    expect(active).not.toBeNull();
    expect(
      active?.closest(`[data-pending-user-input-request-id="${secondRequestId}"]`),
    ).not.toBeNull();
  });

  // Clicking Open thread on the linked-only peer child MUST open it via the authorized peer link!
  await screen.getByRole("button", { name: "Open thread", exact: true }).click();
  await expect.element(screen.getByText(`Answer 0 for ${linkedChild.id}.`)).toBeVisible();

  // Open the linked thread's Agent panel and open the grandchild from linked Tasks!
  await screen.getByRole("button", { name: "Open agent panel" }).click();
  await expect.element(screen.getByText("Linked peer grandchild")).toBeVisible();
  await screen.getByRole("button", { name: "Open thread", exact: true }).click();
  await expect.element(screen.getByText(`Answer 0 for ${linkedGrandchild.id}.`)).toBeVisible();
});

it("scopes Respond focus to the active pane, focuses the current question step control, and scrolls/mounts off-window approvals before focusing (R2-7)", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await page.viewport(1280, 720);
  const historyThread = threadWithHistory("tasks-r27", 60);
  const approvalBase = withCommandApproval("tasks-r27-approval");
  const questionBase = threadWithQuestion("tasks-r27-question", "Step 1 free text?");
  const approvalRequest = approvalBase.runtimeRequests[0]!;
  const approvalItemBase = approvalBase.items.find((item) => item.type === "approval_request")!;
  const questionRequestBase = questionBase.runtimeRequests![0]!;
  const questionItemBase = questionBase.items.find((item) => item.type === "user_input_request")!;
  if (
    approvalItemBase.type !== "approval_request" ||
    questionItemBase.type !== "user_input_request" ||
    questionRequestBase.kind !== "user_input"
  ) {
    throw new Error("missing approval or question fixture");
  }
  const twoStepQuestions = [
    {
      ...questionItemBase.questions[0]!,
      id: "step-1",
      header: "Step 1",
      question: "Step 1 free text?",
      allowCustomAnswer: true,
    },
    {
      id: "step-2",
      header: "Step 2",
      question: "Step 2 choice only?",
      required: true,
      allowCustomAnswer: false,
      options: [
        { label: "Confirm step 2", value: "confirm", description: "Proceed with step 2" },
        { label: "Skip step 2", value: "skip", description: "Skip step 2" },
      ],
    },
  ];
  const twoStepQuestionRequest = questionRequestBase;
  const firstRunId = historyThread.runs[0]!.id;
  const approvalItem = {
    ...approvalItemBase,
    threadId: historyThread.id,
    runId: firstRunId,
    sequence: 1,
    prompt: "Run early approval command?",
  };
  const questionItem = {
    ...questionItemBase,
    threadId: historyThread.id,
    runId: historyThread.runs.at(-1)!.id,
    sequence: 999,
    questions: twoStepQuestions,
  };
  const thread = {
    ...historyThread,
    items: [approvalItem, ...historyThread.items, questionItem],
    runtimeRequests: [approvalRequest, twoStepQuestionRequest],
  };

  const draftKey = userInputDraftKey(ENVIRONMENT_ID, thread.id, twoStepQuestionRequest.id);
  if (draftKey) {
    usePendingUserInputQuestionIndex.setState({ [draftKey]: 1 });
  }
  using _resetStep = {
    [Symbol.dispose]: () => {
      usePendingUserInputQuestionIndex.setState({});
    },
  };

  // Mount a decoy element OUTSIDE [data-chat-column] with the SAME requestId as the question.
  const decoy = document.createElement("div");
  decoy.setAttribute("data-pending-request-id", twoStepQuestionRequest.id);
  const decoyButton = document.createElement("button");
  decoyButton.type = "button";
  decoyButton.textContent = "Other pane approval";
  decoy.append(decoyButton);
  document.body.prepend(decoy);
  using _decoy = { [Symbol.dispose]: () => decoy.remove() };

  const epoch = "7".repeat(64);
  const directTasksFrames: ReadonlyArray<ThreadTasksFrameV1> = [
    {
      version: 1,
      epoch,
      revision: 1,
      kind: "reset",
      ownerAvailability: "complete",
      totalCount: 2,
    },
    {
      version: 1,
      epoch,
      revision: 1,
      kind: "rows",
      index: 0,
      entries: [
        {
          kind: "row",
          row: {
            key: "1".repeat(64),
            kind: "request",
            request: "question",
            title: "Two-step question row",
            control: { kind: "readOnly", reason: "awaiting_input" },
            navigation: { kind: "request", requestId: twoStepQuestionRequest.id },
          },
        },
        {
          kind: "row",
          row: {
            key: "2".repeat(64),
            kind: "request",
            request: "approval",
            title: "Early off-window approval row",
            control: { kind: "readOnly", reason: "awaiting_input" },
            navigation: { kind: "request", requestId: approvalRequest.id },
          },
        },
      ],
    },
    {
      version: 1,
      epoch,
      revision: 1,
      kind: "ready",
      totalCount: 2,
      finalChunkIndex: 0,
    },
  ];

  using _environment = installFakeEnvironment([thread], {
    capabilities: { threadTasksV1: true },
  });
  using _directTasks = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks, () =>
    Stream.concat(Stream.fromIterable(directTasksFrames), Stream.never),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot supplies the router for the full workspace layout.
  await using screen = await render(<AppRoot router={router} />, { router: false });

  // Wait for initial mount & step 2 of the question before refreshing the session for Tasks capabilities.
  await expect.element(screen.getByText("Step 2 choice only?")).toBeVisible();
  if (
    appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.environment.capabilities
      .threadTasksV1 !== true
  ) {
    await resetFakeEnvironmentSession();
    await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID, {
      reportFailure: false,
    });
    await act(() =>
      appAtomRegistry.refresh(
        serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
      ),
    );
  }
  await vi.waitFor(() => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID));
    expect(config?.environment.capabilities.threadTasksV1).toBe(true);
  });

  await act(() => {
    useRightPanelStore
      .getState()
      .openAgentSection(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tasks");
  });
  await expect.element(screen.getByText("Two-step question row")).toBeVisible();

  const chatColumn = document.querySelector<HTMLElement>("[data-chat-column]")!;
  const panelThread = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await act(() => useRightPanelStore.getState().setMaximized(panelThread, true));
  expect(chatColumn.inert).toBe(true);

  const respondButtons = screen.getByRole("button", { name: "Respond", exact: true });
  await respondButtons.nth(0).click();
  await vi.waitFor(() => {
    expect(chatColumn.inert).toBe(false);
    const active = document.activeElement;
    expect(active).not.toBeNull();
    expect(active?.textContent).not.toBe("Other pane approval");
    expect(active?.textContent).toContain("Confirm step 2");
    expect(
      active?.closest(`[data-pending-user-input-request-id="${twoStepQuestionRequest.id}"]`),
    ).not.toBeNull();
  });

  // 2. Verify the early approval row is genuinely off-window before clicking Respond.
  expect(chatColumn.querySelector(`[data-pending-request-id="${approvalRequest.id}"]`)).toBeNull();

  // Click Respond on the off-window approval: MUST mount/scroll the approval row and focus its enabled approval button (NOT <code>, NOT composer!).
  await act(() => useRightPanelStore.getState().setMaximized(panelThread, true));
  expect(chatColumn.inert).toBe(true);
  await respondButtons.nth(1).click();
  await vi.waitFor(() => {
    expect(chatColumn.inert).toBe(false);
    const approvalEl = chatColumn.querySelector(
      `[data-pending-request-id="${approvalRequest.id}"]`,
    );
    expect(approvalEl).not.toBeNull();
    const active = document.activeElement;
    expect(active).not.toBeNull();
    expect(approvalEl!.contains(active)).toBe(true);
    expect(active?.tagName).toBe("BUTTON");
  });

  // Hold the actual response controls disabled so the request waits for an actionable mount.
  const approvalSelector = `[data-pending-request-id="${approvalRequest.id}"]`;
  const approvalViewport = chatColumn.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  for (const control of approvalViewport.querySelectorAll<HTMLButtonElement>(
    `${approvalSelector} [data-approval-response-control]`,
  )) {
    control.disabled = true;
  }
  await respondButtons.nth(1).click();
  expect(document.activeElement).toBe(respondButtons.nth(1).element());

  await act(() =>
    emitThreadEvent(thread.id, {
      type: "runtime-request.updated",
      payload: { ...approvalRequest, status: "resolved", decision: "accept" },
    }),
  );
  await vi.waitFor(() => expect(approvalViewport.querySelector(approvalSelector)).toBeNull());
  const laterMount = document.createElement("div");
  laterMount.dataset.pendingRequestId = approvalRequest.id;
  const laterResponse = document.createElement("button");
  laterResponse.dataset.approvalResponseControl = "";
  laterResponse.textContent = "A later control";
  laterMount.append(laterResponse);
  using _laterMount = { [Symbol.dispose]: () => laterMount.remove() };
  await act(() => approvalViewport.append(laterMount));
  expect(document.activeElement).toBe(respondButtons.nth(1).element());
});

it("a sent message keeps its prompt in the saved draft until its file finishes uploading", async () => {
  const thread = threadWithHistory("thread-56383", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const savedPrompt = () =>
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "";
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();

  await userEvent.click(editor);
  await insertText("Summarise the slowest steps");
  await vi.waitFor(() => expect(savedPrompt()).toContain("Summarise the slowest steps"));
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(savedPrompt()).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(savedPrompt()).toContain("Summarise the slowest steps");
});
