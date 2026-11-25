import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostWorkspaceView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import type { ThreadToolsReadState } from "@t3tools/client-runtime/state/thread-tools";
import { threadToolsReadFixtures } from "@t3tools/client-runtime/state/thread-tools-fixtures";
import type { AgentPanelConfig } from "@t3tools/client-runtime/state/threads";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ThreadContextPolicy,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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

  it("shows Context policy status for viewer, enables lease-bound editing for trusted operator, and removes edit on downgrade or expiry", async () => {
    const providerId = ProviderInstanceId.make("codex-team");
    const ptId = ProviderThreadId.make("team-pt-1");
    const sessionId = ProviderSessionId.make("team-sess-1");
    const cmdId = CommandId.make("team-saved-1");
    const selection = { instanceId: providerId, model: "gpt-5.4" };
    const threadProjection = {
      thread: {
        id: FIXTURE_THREAD_ID,
        projectId: "proj-1",
        title: "Shared team thread",
        providerInstanceId: providerId,
        modelSelection: selection,
        activeProviderThreadId: ptId,
        interactionMode: "default",
        deletedAt: null,
        lineage: {
          rootThreadId: FIXTURE_THREAD_ID,
          parentThreadId: null,
          relationshipToParent: null,
        },
        contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
        contextPolicyRevision: cmdId,
      },
      effectiveContextPolicy: {
        key: { source: "thread", revision: cmdId },
        policy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
      },
      providerThreads: [
        {
          id: ptId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: providerId,
          providerSessionId: sessionId,
          status: "idle",
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "n-1",
            strength: "strong",
          },
          nativeMetadata: { modelSelection: selection },
          updatedAt: DateTime.makeUnsafe("2026-11-24T12:00:00.000Z"),
          contextUsage: { usedTokens: 40_000, maxTokens: 200_000 },
          contextPolicyBinding: {
            key: { source: "thread", revision: cmdId },
            basis: { modelSelection: selection, windowTokens: 200_000 },
            attachment: {
              providerThreadId: ptId,
              providerSessionId: sessionId,
              nativeThreadId: "n-1",
              generation: "g-1",
            },
            result: { status: "applied", target: { mode: "threshold", atTokens: 120_000 } },
          },
        },
      ],
      providerTurns: [],
      turnItems: [],
      visibleTurnItems: [],
      messages: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const serverConfig: AgentPanelConfig = {
      environment: { capabilities: { threadContextPolicy: true } },
      providers: [
        {
          instanceId: providerId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Team Codex",
          models: [],
          auth: { status: "authenticated" },
          capabilities: {
            context: {
              usageReporting: "live",
              manualCompaction: true,
              autoCompaction: {
                mode: "native",
                threadPolicy: {
                  mode: "native",
                  thresholds: 1,
                  canDisableRoutine: true,
                  scope: "request",
                  applies: "nextRequest",
                  limits: { minTokens: 10_000, maxTokens: 190_000 },
                },
              },
            },
          },
        },
      ],
    };

    const setContextPolicy = vi.fn(
      async (_threadId: ThreadId, _policy: ThreadContextPolicy | null, _cmd: CommandId) => ({
        ok: true as const,
      }),
    );
    const { workspace: baseViewer } = makeWorkspace({ profile: "viewer" });
    const viewerWorkspace: TeamHostWorkspaceView = {
      ...baseViewer,
      thread: () =>
        Atom.make(AsyncResult.success<OrchestrationV2ThreadProjection | null>(threadProjection)),
      serverConfig: Atom.make(AsyncResult.success<AgentPanelConfig | null>(serverConfig)),
      threadSynchronized: () => Atom.make(true),
      setContextPolicy: null,
    };

    await using screen = await render(
      <TeamHostWorkspace workspace={viewerWorkspace} close={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Shared team thread" }));
    await expect.element(screen.getByText("Compaction policy")).toBeVisible();
    await expect.element(screen.getByText("Applied", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Compact at 120,000 tokens")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit policy" }))
      .not.toBeInTheDocument();

    // Trusted operator sees status AND editor and dispatches through setContextPolicy.
    const operatorWorkspace: TeamHostWorkspaceView = {
      ...viewerWorkspace,
      key: 2,
      canSend: true,
      send: vi.fn(async () => "sent" as const),
      setContextPolicy,
    };
    await screen.rerender(<TeamHostWorkspace workspace={operatorWorkspace} close={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Edit policy" }));
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(setContextPolicy).toHaveBeenCalledOnce();
    expect(setContextPolicy.mock.calls[0]![0]).toBe(FIXTURE_THREAD_ID);
    expect(setContextPolicy.mock.calls[0]![1]).toEqual({
      mode: "threshold",
      at: { unit: "tokens", value: 120_000 },
    });

    // Downgrade to viewer removes edit action immediately while keeping status visible.
    await screen.rerender(<TeamHostWorkspace workspace={viewerWorkspace} close={vi.fn()} />);
    await expect.element(screen.getByText("Compaction policy")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit policy" }))
      .not.toBeInTheDocument();

    // Lease expiry removes edit action and hides stale confirmed status immediately.
    await screen.rerender(
      <TeamHostWorkspace
        workspace={{ ...operatorWorkspace, phase: "connecting", canSend: false }}
        close={vi.fn()}
      />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Edit policy" }))
      .not.toBeInTheDocument();
  });
});
