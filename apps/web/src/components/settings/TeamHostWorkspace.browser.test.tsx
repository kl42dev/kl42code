import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostWorkspaceView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import type { ThreadToolsReadState } from "@t3tools/client-runtime/state/thread-tools";
import { threadToolsReadFixtures } from "@t3tools/client-runtime/state/thread-tools-fixtures";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TeamHostWorkspace } from "./TeamHostWorkspace";

const FIXTURE_THREAD_ID = threadToolsReadFixtures.scopedDirect.state.snapshot.threadId;

function makeWorkspace(options: { readonly profile: "viewer" | "trusted-operator" }) {
  const onExpandRead = vi.fn();
  const onRefresh = vi.fn();
  const threadSummary = {
    id: FIXTURE_THREAD_ID,
    title: "Shared team thread",
  } as unknown as OrchestrationV2ShellSnapshot["threads"][number];
  const shellSnapshot = {
    threads: [threadSummary],
    projects: [],
  } as unknown as OrchestrationV2ShellSnapshot;
  const threadProjection = {
    thread: {
      id: FIXTURE_THREAD_ID,
      title: "Shared team thread",
      interactionMode: "default",
    },
    messages: [],
  } as unknown as OrchestrationV2ThreadProjection;

  const collapsedAtom = Atom.make<ThreadToolsReadState>({ status: "collapsed" });
  const expandedAtom = Atom.readable(
    () => {
      onExpandRead();
      return threadToolsReadFixtures.scopedDirect.state;
    },
    () => {
      onRefresh();
    },
  );

  const workspace: TeamHostWorkspaceView = {
    key: options.profile === "viewer" ? 1 : 2,
    label: "Shared Mac mini",
    teamLabel: "Alpha",
    phase: "connected",
    canSend: options.profile === "trusted-operator",
    shell: Atom.make(AsyncResult.success<OrchestrationV2ShellSnapshot | null>(shellSnapshot)),
    thread: () =>
      Atom.make(AsyncResult.success<OrchestrationV2ThreadProjection | null>(threadProjection)),
    tools: (_id: ThreadId, expanded: boolean) => (expanded ? expandedAtom : collapsedAtom),
    toolsTarget: (id: ThreadId) => Atom.make({ kind: "self" as const, targetThreadId: id }),
    toolsSummary: () => Atom.make(EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION),
    send: options.profile === "trusted-operator" ? vi.fn(async () => "sent" as const) : null,
  };

  return { workspace, onExpandRead, onRefresh };
}

describe("TeamHostWorkspace", () => {
  it("exposes a collapsed read-only Tools disclosure for viewer and trusted-operator threads", async () => {
    for (const profile of ["viewer", "trusted-operator"] as const) {
      const { workspace, onExpandRead, onRefresh } = makeWorkspace({ profile });
      await using screen = await render(
        <TeamHostWorkspace workspace={workspace} close={vi.fn()} />,
      );

      await userEvent.click(screen.getByRole("button", { name: "Shared team thread" }));
      const toolsToggle = screen.getByRole("button", { name: "Tools" });
      await expect.element(toolsToggle).toHaveAttribute("aria-expanded", "false");
      expect(onExpandRead).not.toHaveBeenCalled();

      await userEvent.click(toolsToggle);
      await expect.element(toolsToggle).toHaveAttribute("aria-expanded", "true");
      expect(onExpandRead).toHaveBeenCalled();
      await expect.element(screen.getByText("T3 tool groups")).toBeVisible();
      await expect.element(screen.getByText("Provider tools")).not.toBeInTheDocument();
      expect(
        screen.container.querySelectorAll('[role="switch"], input[type="checkbox"]').length,
      ).toBe(0);

      await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(onRefresh).toHaveBeenCalledOnce();
    }
  });

  it("hides Team Host Tools inventory immediately when the workspace leaves connected phase on lease expiry", async () => {
    const { workspace } = makeWorkspace({ profile: "viewer" });
    await using screen = await render(<TeamHostWorkspace workspace={workspace} close={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "Shared team thread" }));
    await userEvent.click(screen.getByRole("button", { name: "Tools" }));
    await expect.element(screen.getByText("T3 tool groups")).toBeVisible();

    const expiredWorkspace: TeamHostWorkspaceView = {
      ...workspace,
      phase: "connecting",
    };
    await screen.rerender(<TeamHostWorkspace workspace={expiredWorkspace} close={vi.fn()} />);

    await expect.element(screen.getByText("Connecting…")).toBeVisible();
    await expect.element(screen.getByText("T3 tool groups")).not.toBeInTheDocument();
  });
});
