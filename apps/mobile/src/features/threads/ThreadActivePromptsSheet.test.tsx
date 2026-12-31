import { skillsManagerFixture } from "@t3tools/client-runtime/state/skillsManager.fixture";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    configs: new Map<EnvironmentId, unknown>(),
    environments: [] as Array<{ readonly environmentId: EnvironmentId }>,
    navigate: vi.fn(),
    goBack: vi.fn(),
    openSettings: vi.fn(),
    useSkillsManager: vi.fn(),
    stopBinding: vi.fn(),
    projectionRuntime: null as { activeRunId: string } | null,
    interrupt: vi.fn(),
    stopPress: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("gt-react-native", () => ({
  useGT: () => (text: string, vars?: Record<string, unknown>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? "")) : text,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate, goBack: mocks.goBack }),
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({
    title,
    onClose,
    actions,
  }: {
    title: string;
    onClose: () => void;
    actions?: { accessibilityLabel: string; disabled?: boolean; onPress: () => void }[];
  }) => (
    <header>
      <h1>{title}</h1>
      <button onClick={onClose}>Close route</button>
      {actions?.map((action) => (
        <button key={action.accessibilityLabel} disabled={action.disabled} onClick={action.onPress}>
          {action.accessibilityLabel}
        </button>
      ))}
    </header>
  ),
}));
vi.mock("../../state/remoteComposerStop", () => ({
  useMobileComposerStopBinding: mocks.stopBinding,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    threadShellAtom: () => Atom.make({ runtime: mocks.projectionRuntime }),
  },
  threadEnvironment: { interruptTurn: {} },
}));
vi.mock("@t3tools/client-runtime/state/thread-execution", () => ({
  threadRuntimeHasInterruptibleRun: (runtime: unknown) => runtime !== null,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.interrupt }));
vi.mock("./ThreadComposerStopFeedback", () => ({ ThreadComposerStopFeedback: () => null }));
vi.mock("../../state/library", () => ({ library: {} }));
vi.mock("@t3tools/client-runtime/state/libraryCheckout", () => ({
  checkoutPromptsAtom: (_command: unknown, config: { checkout?: unknown } | undefined) =>
    Atom.make(config?.checkout),
}));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => mocks.configs,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("../settings/settings-navigation", () => ({
  openSettings: (...args: unknown[]) => mocks.openSettings(...args),
}));
vi.mock("../skills/useSkillsManager", () => ({
  useSkillsManager: (input: unknown) => mocks.useSkillsManager(input),
}));
vi.mock("../skills/SkillsManagerView", () => ({
  SkillsManagerView: ({ onOpenLabs }: { onOpenLabs?: () => void }) => (
    <div data-skills-view="true">
      {onOpenLabs ? <button onClick={onOpenLabs}>Open Labs</button> : null}
    </div>
  ),
}));

import { SkillsRouteScreen } from "./ThreadActivePromptsSheet";
import { useThreadActivePromptsControl } from "./useThreadActivePromptsMenu";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadId = ThreadId.make("thread-1");
const instanceId = ProviderInstanceId.make("codex");

function makeConfig(overrides?: {
  readonly activePromptsEnabled?: boolean;
  readonly envPins?: readonly string[];
  readonly projectPins?: readonly string[];
}) {
  return {
    environment: { environmentId },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      activePromptsEnabled: overrides?.activePromptsEnabled ?? true,
      defaultActivePromptSkills: overrides?.envPins ?? [],
      projectSettingsOverrides: overrides?.projectPins
        ? { [projectId]: { defaultActivePromptSkills: [...overrides.projectPins] } }
        : {},
    },
    providers: [{ instanceId, driver: "codex" as const }],
  };
}

function renderTree(element: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

describe("useThreadActivePromptsControl", () => {
  it("opens Skills from saved project, saved scratch, project draft, and Chat draft without opening the adapter while closed", () => {
    mocks.configs.clear();
    mocks.navigate.mockReset();
    mocks.useSkillsManager.mockReset();
    mocks.configs.set(
      environmentId,
      makeConfig({ envPins: ["global-skill"], projectPins: ["project-skill"] }),
    );

    const savedThread = {
      environmentId,
      id: threadId,
      projectId,
      providerInstanceId: instanceId,
      source: { activePromptSkills: ["review", "lint"] },
    } as unknown as EnvironmentThreadShell;

    function Probe(props: Parameters<typeof useThreadActivePromptsControl>[0]) {
      const action = useThreadActivePromptsControl(props);
      return (
        <div>
          {action ? (
            <button aria-label={action.accessibilityLabel} onClick={action.onPress}>
              {action.accessibilityLabel}
            </button>
          ) : null}
        </div>
      );
    }

    // 1. Saved project thread
    {
      using screen = renderTree(
        <Probe
          thread={savedThread}
          skillsLaunch={{
            environmentId,
            savedThreadId: threadId,
            draftProjectId: null,
            isScratch: false,
            requestedTab: "thread",
          }}
        />,
      );
      const btn = screen.container.querySelector("button")!;
      expect(btn.getAttribute("aria-label")).toBe("Skills (2 on)");
      act(() => btn.click());
      expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
        environmentId,
        savedThreadId: threadId,
        draftProjectId: null,
        isScratch: false,
        requestedTab: "thread",
      });
    }

    // 2. Saved scratch thread (paused D-3 still shows entry with paused count)
    mocks.configs.set(
      environmentId,
      makeConfig({ activePromptsEnabled: false, envPins: ["global-skill"] }),
    );
    {
      using screen = renderTree(
        <Probe
          thread={{ ...savedThread, source: {} } as unknown as EnvironmentThreadShell}
          skillsLaunch={{
            environmentId,
            savedThreadId: threadId,
            draftProjectId: null,
            isScratch: true,
            requestedTab: "thread",
          }}
        />,
      );
      const btn = screen.container.querySelector("button")!;
      expect(btn.getAttribute("aria-label")).toBe("Skills (1 paused)");
      act(() => btn.click());
      expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
        environmentId,
        savedThreadId: threadId,
        draftProjectId: null,
        isScratch: true,
        requestedTab: "thread",
      });
    }

    // 3. Project draft without a saved thread shell
    mocks.configs.set(
      environmentId,
      makeConfig({
        envPins: ["global-skill"],
        projectPins: ["project-skill-a", "project-skill-b"],
      }),
    );
    {
      using screen = renderTree(
        <Probe
          skillsLaunch={{
            environmentId,
            savedThreadId: null,
            draftProjectId: projectId,
            isScratch: false,
            draftInstanceId: instanceId,
            requestedTab: "project",
          }}
        />,
      );
      const btn = screen.container.querySelector("button")!;
      expect(btn.getAttribute("aria-label")).toBe("Skills (2 on)");
      act(() => btn.click());
      expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
        environmentId,
        savedThreadId: null,
        draftProjectId: projectId,
        isScratch: false,
        draftInstanceId: instanceId,
        requestedTab: "project",
      });
    }

    mocks.configs.set(environmentId, {
      ...makeConfig({ envPins: ["global-skill"] }),
      checkout: { activePrompts: [], instructions: ["rules", "guidelines"], skills: [] },
    });
    {
      using screen = renderTree(
        <Probe thread={{ ...savedThread, source: {} } as EnvironmentThreadShell} />,
      );
      expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toBe(
        "Skills (2 on)",
      );
    }
    mocks.configs.set(environmentId, {
      ...makeConfig(),
      checkout: {
        state: "ready",
        status: "stale",
        activePrompts: ["review"],
        instructions: [],
        skills: [],
      },
    });
    {
      using screen = renderTree(
        <Probe thread={{ ...savedThread, source: {} } as EnvironmentThreadShell} />,
      );
      expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toBe(
        "Skills · Unavailable",
      );
    }
    mocks.configs.set(environmentId, {
      ...makeConfig(),
      checkout: {
        state: "ready",
        status: "stale",
        activePrompts: ["review"],
        unavailablePromptNames: ["review"],
        instructions: [],
        skills: [],
      },
    });
    {
      using screen = renderTree(<Probe thread={savedThread} />);
      expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toBe(
        "Skills (1 on) · Unavailable",
      );
    }
    mocks.configs.set(environmentId, makeConfig({ envPins: ["global-skill"] }));

    // 4. Chat draft without a saved thread shell or project
    {
      using screen = renderTree(
        <Probe
          skillsLaunch={{
            environmentId,
            savedThreadId: null,
            draftProjectId: null,
            isScratch: true,
            draftInstanceId: instanceId,
            requestedTab: "environment",
          }}
        />,
      );
      const btn = screen.container.querySelector("button")!;
      expect(btn.getAttribute("aria-label")).toBe("Skills (1 on)");
      act(() => btn.click());
      expect(mocks.navigate).toHaveBeenLastCalledWith("Skills", {
        environmentId,
        savedThreadId: null,
        draftProjectId: null,
        isScratch: true,
        draftInstanceId: instanceId,
        requestedTab: "environment",
      });
    }

    expect(mocks.useSkillsManager).not.toHaveBeenCalled();
  });
});

describe("SkillsRouteScreen", () => {
  it("forwards explicit launch context even without a saved shell and wires close + Labs actions", () => {
    mocks.goBack.mockReset();
    mocks.stopBinding.mockReset().mockReturnValue({ snapshot: { handlesPress: false } });
    mocks.openSettings.mockReset();
    mocks.useSkillsManager.mockReset().mockReturnValue({
      adapter: {},
      snapshot: skillsManagerFixture.draft,
      visibility: "visible",
      setCreateSheetOpen: vi.fn(),
    });
    mocks.environments = [{ environmentId }];

    using routeScreen = renderTree(
      <SkillsRouteScreen
        route={{
          params: {
            environmentId,
            savedThreadId: null,
            draftProjectId: projectId,
            isScratch: false,
            requestedTab: "project",
            requestedDriver: ProviderDriverKind.make("codex"),
            draftInstanceId: instanceId,
            groupProjectIds: [projectId],
          },
        }}
      />,
    );

    expect(mocks.useSkillsManager).toHaveBeenCalledWith({
      context: {
        environmentId,
        savedThreadId: null,
        draftProjectId: projectId,
        isScratch: false,
        requestedTab: "project",
        requestedDriver: "codex",
      },
      draftInstanceId: instanceId,
      groupProjectIds: [projectId],
      localPackageFilter: undefined,
      teamScope: undefined,
    });

    const buttons = [...routeScreen.container.querySelectorAll("button")];
    act(() => buttons.find((b) => b.textContent === "Close route")!.click());
    expect(mocks.goBack).toHaveBeenCalledTimes(1);
    act(() => buttons.find((b) => b.textContent === "Open Labs")!.click());
    expect(mocks.openSettings).toHaveBeenCalledWith(expect.anything(), "SettingsLabs");
  });
});

it.each([true, false])(
  "binds Composer Stop with handlesPress=%s and passes through the file viewer",
  async (handlesPress) => {
    mocks.useSkillsManager.mockReset().mockReturnValue({ adapter: {} });
    mocks.projectionRuntime = { activeRunId: "run-1" };
    mocks.stopPress.mockReset().mockResolvedValue({ kind: "guarded" });
    mocks.interrupt.mockReset().mockResolvedValue({ _tag: "Success" });
    mocks.stopBinding.mockReset().mockReturnValue({
      snapshot: { handlesPress, phase: "cleared", action: { enabled: true } },
      press: mocks.stopPress,
      dismiss: mocks.dismiss,
    });
    using screen = renderTree(
      <SkillsRouteScreen
        route={{ params: { environmentId, savedThreadId: threadId, fileViewer: "thread" } }}
      />,
    );
    expect(mocks.stopBinding).toHaveBeenLastCalledWith({ environmentId, threadId }, "direct");
    expect(mocks.useSkillsManager).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ fileViewer: "thread" }) }),
    );
    const stop = [...screen.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Stop",
    );
    expect(stop?.disabled).toBe(false);
    await act(async () => stop!.click());
    if (handlesPress) {
      expect(mocks.stopPress).toHaveBeenCalledOnce();
      expect(mocks.interrupt).not.toHaveBeenCalled();
    } else {
      expect(mocks.stopPress).not.toHaveBeenCalled();
      expect(mocks.interrupt).toHaveBeenCalledWith({
        environmentId,
        input: { threadId, runId: "run-1" },
      });
      expect(stop?.disabled).toBe(true);
    }
    mocks.projectionRuntime = null;
  },
);
