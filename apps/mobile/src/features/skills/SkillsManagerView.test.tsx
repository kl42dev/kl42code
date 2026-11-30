import { RegistryContext } from "@effect/atom-react";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { skillsManagerFixture } from "@t3tools/client-runtime/state/skillsManager.fixture";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import { LibraryComponentId, LibraryPackageId } from "@t3tools/contracts/library";
import { AtomRegistry } from "effect/reactivity";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => {
  const backListeners = new Set<() => boolean>();
  return {
    mocks: {
      focused: true,
      appActive: true,
      paneRole: null as "sidebar" | "content" | "inspector" | null,
      backListeners,
      alert: vi.fn(),
      createSkillsManager: vi.fn(),
      serverConfig: null as unknown,
      environments: [] as ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly label: string;
        readonly connection: { readonly phase: string };
      }>,
      horizontalScrollUsed: false,
      screenScrollViewUsed: false,
    },
  };
});

vi.mock("gt-react-native", () => ({
  useGT: () => (text: string, vars?: Record<string, unknown>) =>
    vars
      ? text
          .replace(
            /\{(\w+),\s*plural,\s*one\s*\{([^}]*)\}\s*other\s*\{([^}]*)\}\}/g,
            (_, k, one, other) =>
              Number(vars[k]) === 1
                ? one.replace(`{${k}}`, String(vars[k]))
                : other.replace(`{${k}}`, String(vars[k])),
          )
          .replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""))
      : text,
  useLocale: () => "en",
  useMessages: () => (text: string) => text,
}));

vi.mock("react-native", () => ({
  Alert: { alert: mocks.alert },
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      mocks.backListeners.add(listener);
      return {
        remove: () => {
          mocks.backListeners.delete(listener);
        },
      };
    },
  },
  ScrollView: ({ children, horizontal }: { children?: ReactNode; horizontal?: boolean }) => {
    if (horizontal) mocks.horizontalScrollUsed = true;
    return <div data-scroll="vertical">{children}</div>;
  },
  View: ({
    children,
    accessibilityRole,
    className,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
    className?: string;
  }) => (
    <div role={accessibilityRole} data-class={className}>
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityRole,
    accessibilityLabel,
    accessibilityHint,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    accessibilityState?: { selected?: boolean; disabled?: boolean };
  }) => (
    <button
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
      aria-selected={accessibilityState?.selected}
      disabled={Boolean(disabled || accessibilityState?.disabled)}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => mocks.focused,
}));
vi.mock("@t3tools/client-runtime/state/skillsManager", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@t3tools/client-runtime/state/skillsManager")>();
  return {
    ...actual,
    createSkillsManager: (...args: unknown[]) => mocks.createSkillsManager(...args),
  };
});
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span role="progressbar">Loading</span>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
    selectable,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
    selectable?: boolean;
  }) => (
    <span role={accessibilityRole} data-selectable={selectable ? "true" : undefined}>
      {children}
    </span>
  ),
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    editable = true,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (text: string) => void;
    editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={!editable}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    accessibilityHint,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      role="button"
      aria-label={accessibilityLabel ?? label}
      aria-description={accessibilityHint}
      disabled={Boolean(disabled)}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Pane", () => ({
  usePaneRole: () => mocks.paneRole,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children, horizontal }: { children?: ReactNode; horizontal?: boolean }) => {
    mocks.screenScrollViewUsed = true;
    if (horizontal) mocks.horizontalScrollUsed = true;
    return <div data-screen-scroll="vertical">{children}</div>;
  },
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: (props: {
    title: string;
    children?: ReactNode;
    dismissDisabled?: boolean;
    onRequestClose?: (() => void) | undefined;
    onClose: () => void;
  }) => {
    const [isOpen, setIsOpen] = useState(true);
    const intercepted = Boolean(props.onRequestClose);
    const preventNativeDismiss = Boolean(props.dismissDisabled || intercepted);
    const handleHeaderClose = () => {
      if (props.dismissDisabled) return;
      if (props.onRequestClose) {
        props.onRequestClose();
        return;
      }
      setIsOpen(false);
      props.onClose();
    };
    const handleNativeDismiss = () => {
      if (preventNativeDismiss) {
        if (intercepted && !props.dismissDisabled) props.onRequestClose?.();
        return;
      }
      setIsOpen(false);
      props.onClose();
    };
    return (
      <section
        data-sheet="true"
        data-is-open={isOpen ? "true" : "false"}
        data-dismiss-disabled={props.dismissDisabled ? "true" : "false"}
        data-prevent-native-dismiss={preventNativeDismiss ? "true" : "false"}
        aria-label={props.title}
      >
        <h1>{props.title}</h1>
        <button
          aria-label={`Close ${props.title}`}
          disabled={Boolean(props.dismissDisabled)}
          onClick={handleHeaderClose}
        >
          Close sheet
        </button>
        <button aria-label={`Native dismiss ${props.title}`} onClick={handleNativeDismiss}>
          Native dismiss
        </button>
        {props.children}
      </section>
    );
  },
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel?: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (next: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={accessibilityLabel}
      aria-checked={value}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {value ? "on" : "off"}
    </button>
  ),
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../lib/appState", () => ({ useAppActive: () => mocks.appActive }));
vi.mock("../../lib/runtime", () => ({ runtime: { runPromiseExit: vi.fn() } }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid-1" }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => mocks.serverConfig,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("../../state/library", () => ({ library: {} }));
vi.mock("../../state/projects", () => ({ environmentProjects: { projectsAtom: {} } }));
vi.mock("../../state/server", () => ({ serverEnvironment: { configValueAtom: () => ({}) } }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => ({}) },
  threadEnvironment: { setActivePrompts: {} },
}));
vi.mock("../settings/components/ConnectRegistrySettings", () => ({
  ConnectRegistrySettings: () => <div data-package-tool="connect-registry" />,
}));
vi.mock("../settings/components/LibraryCheckoutPin", () => ({
  LibraryCheckoutPin: () => <div data-package-tool="checkout-pin" />,
}));
vi.mock("../settings/components/LibraryMcpAuthor", () => ({
  LibraryMcpAuthor: () => <div data-package-tool="mcp-author" />,
}));
vi.mock("../settings/components/ProjectLibrary", () => ({
  ProjectLibrary: () => <div data-package-tool="project-library" />,
}));
vi.mock("../settings/components/RegistryPublish", () => ({
  RegistryPublish: () => <div data-package-tool="registry-publish" />,
}));
vi.mock("../threads/ThreadT3Instructions", () => ({
  ThreadT3InstructionDetail: ({
    section,
    onBack,
  }: {
    section: { text: string };
    onBack: () => void;
  }) => (
    <div>
      <span>{section.text}</span>
      <button onClick={onBack}>Back to list</button>
    </div>
  ),
}));

import {
  NativePrimaryColumnContext,
  NativeWorkspaceInspectorContext,
  NativeWorkspaceTabActivityContext,
} from "../../native/v5-workspace-context";
import { restoreSettingsLinkState, settingsLinkAction } from "../settings/settings-navigation";
import { SkillsManagerView } from "./SkillsManagerView";
import {
  computeSkillsVisibility,
  resolveLibraryDeepLinkParams,
  useSkillsManager,
} from "./useSkillsManager";

function makeStubAdapter(initial: SkillsManagerSnapshot) {
  let current = initial;
  const listeners = new Set<() => void>();
  const ok = Promise.resolve({ ok: true as const, value: undefined });
  const adapter = {
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    getSnapshot: vi.fn(() => current),
    setVisible: vi.fn(),
    setContext: vi.fn(),
    selectProject: vi.fn(),
    setTab: vi.fn(),
    setQuery: vi.fn(),
    setTeamScopes: vi.fn(),
    setLocalPackageFilter: vi.fn(),
    openPackageTools: vi.fn(),
    closePackageTools: vi.fn(),
    openDetail: vi.fn(),
    closeDetail: vi.fn(),
    refresh: vi.fn(),
    retry: vi.fn(),
    loadMore: vi.fn(),
    backToFirstResults: vi.fn(),
    continueHead: vi.fn(),
    compareHead: vi.fn<SkillsManagerAdapter["compareHead"]>(() => "unknown"),
    loadPackageHistory: vi.fn(() => ok),
    openPins: vi.fn(() => ok),
    openInstructions: vi.fn(() => ok),
    openCheckout: vi.fn(() => ok),
    setPins: vi.fn(() => ok),
    createSkill: vi.fn<SkillsManagerAdapter["createSkill"]>(() =>
      Promise.resolve({
        ok: true as const,
        value: { name: "new-skill", discovered: true, pinned: true },
      }),
    ),
    saveFile: vi.fn<SkillsManagerAdapter["saveFile"]>(() => ok),
    deleteFile: vi.fn<SkillsManagerAdapter["deleteFile"]>(() =>
      Promise.resolve({
        ok: true as const,
        value: { deleted: true, filePath: "/repo/SKILL.md", remaining: "none" as const },
      }),
    ),
    previewSelection: vi.fn(() => ok),
    commitSelection: vi.fn(() => ok),
    writeLock: vi.fn(() => ok),
    previewPull: vi.fn(() => ok),
    previewPublish: vi.fn(() => ok),
    confirmRelayReview: vi.fn(() => ok),
    removeRevision: vi.fn(() => ok),
    retryTeams: vi.fn(),
    canUsePackageTools: vi.fn(() => true),
    dispose: vi.fn(),
  } satisfies SkillsManagerAdapter;
  return {
    adapter,
    publish(next: SkillsManagerSnapshot) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

function mountView(snapshot: SkillsManagerSnapshot, onOpenLabs?: () => void) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.focused = true;
  mocks.appActive = true;
  mocks.paneRole = null;
  mocks.backListeners.clear();
  mocks.alert.mockReset();
  mocks.horizontalScrollUsed = false;
  mocks.screenScrollViewUsed = false;
  const stub = makeStubAdapter(snapshot);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(<SkillsManagerView adapter={stub.adapter} onOpenLabs={onOpenLabs} />);
  });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (candidate) =>
        candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label,
    );
  return {
    ...stub,
    container,
    button,
    press: async (label: string) => {
      const target = button(label);
      expect(target, `button "${label}"`).toBeDefined();
      await act(async () => target!.click());
    },
    triggerBack: () => {
      let handled = false;
      act(() => {
        for (const listener of [...mocks.backListeners].reverse()) {
          if (listener()) {
            handled = true;
            break;
          }
        }
      });
      return handled;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

const FIXTURE_KEYS = Object.keys(skillsManagerFixture) as Array<keyof typeof skillsManagerFixture>;

describe("SkillsManagerView shared 21-entry fixture coverage", () => {
  it("covers all 21 frozen fixture entries and never uses horizontal page scrolling", () => {
    expect(FIXTURE_KEYS).toHaveLength(21);
  });

  const assertions: Record<
    keyof typeof skillsManagerFixture,
    (screen: ReturnType<typeof mountView>) => void
  > = {
    savedWorktree(screen) {
      expect(screen.container.textContent).toContain("Saved thread · worktree");
      expect(screen.container.textContent).toContain("Review");
      expect(screen.container.textContent).toContain("Workspace");
      expect(screen.button("Thread")?.getAttribute("aria-selected")).toBe("true");
      expect(screen.button("Manage pins")?.disabled).toBe(false);
      expect(screen.button("T3 instructions")?.disabled).toBe(false);
      expect(screen.button("Checkout pin")?.disabled).toBe(false);
    },
    loading(screen) {
      expect(screen.container.querySelector('[data-sheet="true"]')?.textContent).toContain(
        "Loading details…",
      );
      expect(screen.container.querySelector('[role="progressbar"]')).not.toBeNull();
      expect(screen.button("Refresh")?.disabled).toBe(true);
    },
    inventory(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("# Review");
      expect(sheet?.textContent).toContain("codex (codex) · review · Active");
      expect(sheet?.textContent).toContain("Pin key: review");
      expect(screen.button("Edit")?.disabled).toBe(false);
      expect(screen.button("Delete")?.disabled).toBe(false);
    },
    instructions(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("T3 instructions");
      expect(sheet?.textContent).toContain("codex");
      expect(sheet?.textContent).toContain("No T3 instructions for this thread.");
      expect(screen.button("Refresh")?.disabled).toBe(false);
    },
    checkout(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Active checkout (read-only)");
      expect(sheet?.textContent).toContain("/worktree");
      expect(sheet?.textContent).toContain("Applies: checkout declaration (t3.json)");
      expect(sheet?.textContent).toContain(
        "Lock missing. Sessions in this checkout fail until it is generated.",
      );
      const writeButton = screen.button("Generate lock");
      expect(writeButton?.disabled).toBe(true);
      expect(writeButton?.getAttribute("aria-description")).toContain("read-only");
    },
    coalesced(screen) {
      expect(screen.container.textContent).toContain("Remote Review");
      expect(screen.container.textContent).toContain("Personal");
      expect(screen.container.textContent).toContain("QA Team");
      expect(screen.container.textContent).toContain("Head revision status unknown");
      expect(screen.button("Inspect Remote Review from Personal")).toBeDefined();
      expect(screen.button("Inspect Remote Review from QA Team")).toBeDefined();
    },
    connect(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Choose a source space");
      expect(sheet?.textContent).toContain("Personal");
      expect(sheet?.textContent).toContain("QA Team");
      expect(screen.button("Pull revision")?.disabled).toBe(false);
      expect(screen.button("Open Package tools")?.disabled).toBe(false);
    },
    scopedEviction(screen) {
      expect(screen.container.textContent).toContain("QA Team");
      expect(screen.container.textContent).toContain("Access denied");
      expect(screen.button("Retry QA Team")?.disabled).toBe(false);
      expect(screen.button("Inspect Remote Review from Personal")).toBeDefined();
    },
    pull(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Review pull");
      expect(sheet?.textContent).toContain("Review Kit");
      expect(sheet?.textContent).toContain("Destination: linked");
      expect(screen.button("Confirm pull")?.disabled).toBe(false);
      expect(screen.button("Dismiss")?.disabled).toBe(false);
    },
    package(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Connect Package tools");
      expect(sheet?.textContent).toContain("review-kit");
      expect(sheet?.querySelector('[data-package-tool="connect-registry"]')).not.toBeNull();
      expect(screen.button("Close Package tools")?.disabled).toBe(false);
    },
    globalEviction(screen) {
      expect(screen.container.querySelector('[data-sheet="true"]')).toBeNull();
      expect(screen.container.textContent).toContain("Unavailable");
      expect(screen.container.textContent).toContain(
        "Sign in to WS Connect to browse Personal and Team skills.",
      );
    },
    draft(screen) {
      expect(screen.button("Project")?.getAttribute("aria-selected")).toBe("true");
      expect(screen.button("T3 instructions")).toBeUndefined();
      expect(screen.button("Manage pins")?.disabled).toBe(false);
      expect(screen.button("Checkout pin")?.disabled).toBe(false);
    },
    scratch(screen) {
      expect(screen.container.textContent).toContain("Chat thread");
      expect(screen.button("Checkout pin")).toBeUndefined();
      expect(screen.button("T3 instructions")?.disabled).toBe(false);
    },
    groupPicker(screen) {
      expect(screen.container.textContent).toContain("Choose a project checkout");
      expect(screen.container.textContent).toContain("/second");
      expect(screen.container.textContent).toContain("Unavailable");
      expect(screen.container.textContent).not.toContain("Access denied");
      expect(screen.button("Project")?.disabled).toBe(false);
    },
    heldOfflineQuery(screen) {
      expect(screen.container.textContent).toContain("review-helper");
      expect(screen.container.textContent).toContain(
        "Showing held provider metadata from an older server.",
      );
      expect(screen.container.textContent).toContain("Package-level Local Library fallback.");
      expect(screen.container.textContent).toContain("Connect is offline.");
      expect(screen.container.textContent).toContain("Stale");
      expect(screen.button("Retry Personal")?.disabled).toBe(false);
      expect(screen.button("Retry teams")?.disabled).toBe(false);
    },
    truncatedHead(screen) {
      expect(screen.container.textContent).toContain("More available");
      expect(screen.button("Load more from Personal")?.disabled).toBe(false);
      expect(screen.button("Continue head")?.disabled).toBe(false);
    },
    nextResultWindow(screen) {
      expect(screen.container.textContent).toContain("Showing results window 2");
      expect(screen.container.textContent).toContain("Skill 1000");
      expect(screen.button("Back to first results")?.disabled).toBe(false);
    },
    policyClear(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Active prompts are paused");
      expect(sheet?.textContent).toContain("Managed by Fixture");
      expect(sheet?.textContent).toContain("review");
      const pinButton = screen.button("Pin");
      expect(pinButton?.disabled).toBe(true);
      expect(pinButton?.getAttribute("aria-description")).toContain("paused");
      const unpinButton = screen.button("Unpin review");
      expect(unpinButton?.disabled).toBe(true);
      expect(unpinButton?.getAttribute("aria-description")).toContain("Reset");
      expect(screen.button("Reset override")?.disabled).toBe(false);
      expect(screen.button("Open Labs")?.disabled).toBe(false);
    },
    local(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Review Kit");
      expect(sheet?.textContent).toContain("Project selection");
      expect(sheet?.textContent).toContain("Applies: checkout declaration (t3.json)");
      expect(sheet?.textContent).toContain(
        "Lock missing. Sessions in this checkout fail until it is generated.",
      );
      expect(screen.button("Preview selection")?.disabled).toBe(false);
      expect(screen.button("Publish to Personal")?.disabled).toBe(false);
      expect(sheet?.querySelector('[data-selectable="true"]')).not.toBeNull();
    },
    publish(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Review publish");
      expect(sheet?.textContent).toContain("Source: host · Space: Personal");
      expect(screen.button("Confirm publish")?.disabled).toBe(false);
      expect(screen.button("Dismiss")?.disabled).toBe(false);
    },
    error(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      const alert = sheet?.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Offline. Check your connection and try again.");
      expect(screen.button("Close")?.disabled).toBe(false);
    },
  };

  it.each(FIXTURE_KEYS)(
    "renders fixture entry %s with expected content and accessibility state",
    (key) => {
      using screen = mountView(skillsManagerFixture[key], vi.fn());
      assertions[key](screen);
      expect(mocks.screenScrollViewUsed).toBe(true);
      expect(mocks.horizontalScrollUsed).toBe(false);
    },
  );
});

describe("SkillsManagerView reverse states and native back", () => {
  it("closes Pull review and Package tools via system back gesture/button", async () => {
    using pullScreen = mountView(skillsManagerFixture.pull);
    expect(pullScreen.triggerBack()).toBe(true);
    expect(pullScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);

    await pullScreen.press("Dismiss");
    expect(pullScreen.adapter.closeDetail).toHaveBeenCalledTimes(2);

    using pkgScreen = mountView(skillsManagerFixture.package);
    expect(pkgScreen.triggerBack()).toBe(true);
    expect(pkgScreen.adapter.closePackageTools).toHaveBeenCalledTimes(1);
  });

  it("supports Reset override on policyClear, Back to first results, Continue head, and returning to the group picker", async () => {
    using policyScreen = mountView(skillsManagerFixture.policyClear);
    await policyScreen.press("Reset override");
    expect(policyScreen.adapter.setPins).toHaveBeenCalledWith(null);

    using windowScreen = mountView(skillsManagerFixture.nextResultWindow);
    await windowScreen.press("Back to first results");
    expect(windowScreen.adapter.backToFirstResults).toHaveBeenCalledTimes(1);

    using headScreen = mountView(skillsManagerFixture.truncatedHead);
    await headScreen.press("Continue head");
    expect(headScreen.adapter.continueHead).toHaveBeenCalledTimes(1);

    const groupChoiceSelected: SkillsManagerSnapshot = {
      ...skillsManagerFixture.draft,
      launch: {
        ...skillsManagerFixture.draft.launch,
        choices: skillsManagerFixture.groupPicker.launch.choices,
      },
    };
    using groupReturnScreen = mountView(groupChoiceSelected);
    await groupReturnScreen.press("Change checkout");
    expect(groupReturnScreen.adapter.setContext).toHaveBeenCalledWith(
      expect.objectContaining({ draftProjectId: null, requestedTab: "project" }),
    );
  });

  it("supports pin/unpin, environment Turn all off, Local Package tools without duplicate MCP author, Connect Package tools with 0 revisions, and Create skill back dismissal", async () => {
    const unlockedPins: SkillsManagerSnapshot = {
      ...skillsManagerFixture.savedWorktree,
      detail: {
        kind: "pins",
        scope: "thread",
        stored: ["review"],
      },
    };
    using pinsScreen = mountView(unlockedPins);
    await pinsScreen.press("Unpin review");
    expect(pinsScreen.adapter.setPins).toHaveBeenCalledWith([]);
    await pinsScreen.press("Reset override");
    expect(pinsScreen.adapter.setPins).toHaveBeenCalledWith(null);

    // Item 11: Environment pins offer one-step "Turn all off"
    const envPins: SkillsManagerSnapshot = {
      ...skillsManagerFixture.savedWorktree,
      detail: {
        kind: "pins",
        scope: "environment",
        stored: ["review", "lint"],
      },
    };
    using envPinsScreen = mountView(envPins);
    await envPinsScreen.press("Turn all off");
    expect(envPinsScreen.adapter.setPins).toHaveBeenCalledWith([]);

    // Item 7: Local Package tools with project does NOT duplicate LibraryMcpAuthor
    const localTools: SkillsManagerSnapshot = {
      ...skillsManagerFixture.local,
      detail: null,
      packageTools: true,
    };
    using localToolsScreen = mountView(localTools);
    const sheet = localToolsScreen.container.querySelector('[data-sheet="true"]');
    expect(sheet?.querySelector('[data-package-tool="project-library"]')).not.toBeNull();
    expect(sheet?.querySelector('[data-package-tool="checkout-pin"]')).not.toBeNull();
    expect(sheet?.querySelector('[data-package-tool="mcp-author"]')).toBeNull();
    expect(sheet?.querySelector('[data-package-tool="registry-publish"]')).toBeNull();
    expect(localToolsScreen.triggerBack()).toBe(true);
    expect(localToolsScreen.adapter.closePackageTools).toHaveBeenCalledTimes(1);

    // Without a project, Local Package tools renders the single LibraryMcpAuthor
    const localToolsNoProject: SkillsManagerSnapshot = {
      ...localTools,
      launch: { ...localTools.launch, project: null },
    };
    using localNoProjScreen = mountView(localToolsNoProject);
    expect(
      localNoProjScreen.container.querySelector('[data-package-tool="mcp-author"]'),
    ).not.toBeNull();

    // Item 7: Connect tab opens Connect Package tools even with 0 rows and no Local Library grants
    const privateTeam = skillsManagerFixture.coalesced.teams.find(
      (team) => team.ref.scope === "private",
    )!;
    const namedTeam = skillsManagerFixture.coalesced.teams.find(
      (team) => team.ref.scope !== "private",
    )!;
    const connectEmptyNoLocal: SkillsManagerSnapshot = {
      ...skillsManagerFixture.coalesced,
      tab: "connect",
      rows: [],
      permissions: {
        ...skillsManagerFixture.coalesced.permissions,
        list: false,
        readRevision: false,
        inspect: false,
        inspectCheckout: false,
        exportRevision: false,
        importRevision: false,
      },
    };
    using connectToolsScreen = mountView(connectEmptyNoLocal);
    const pkgBtn = connectToolsScreen.button("Package tools");
    expect(pkgBtn?.disabled).toBe(false);
    await connectToolsScreen.press("Package tools");
    expect(connectToolsScreen.adapter.openPackageTools).toHaveBeenCalledWith(
      undefined,
      namedTeam.ref,
    );
    // With no named teams selected, Connect Package tools targets Personal ("private")
    act(() => connectToolsScreen.publish({ ...connectEmptyNoLocal, teamScopes: [] }));
    await connectToolsScreen.press("Package tools");
    expect(connectToolsScreen.adapter.openPackageTools).toHaveBeenLastCalledWith(
      undefined,
      privateTeam.ref,
    );

    using createScreen = mountView(skillsManagerFixture.savedWorktree);
    await createScreen.press("New skill");
    expect(createScreen.container.querySelector('[data-sheet="true"]')?.textContent).toContain(
      "Create skill",
    );
    expect(createScreen.triggerBack()).toBe(true);
    expect(createScreen.container.querySelector('[data-sheet="true"]')).toBeNull();
  });

  it("intercepts dirty native dismissal on header Close, swipe/Back, de-duplicates, guards stale Alerts, and clears dirty flag on clean reopen", async () => {
    const typeValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // 1. Inventory skill file editor: header Close + native swipe/Back both ask (button stays enabled!)
    using editScreen = mountView(skillsManagerFixture.inventory);
    await editScreen.press("Edit");
    const contentInput = editScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill file content"]',
    )!;
    typeValue(contentInput, "# Review - unsaved edits");
    const editSheet = editScreen.container.querySelector('[data-sheet="true"]')!;
    expect(editSheet.getAttribute("data-dismiss-disabled")).toBe("false");
    expect(editSheet.getAttribute("data-prevent-native-dismiss")).toBe("true");
    expect(editScreen.button("Close Review")?.disabled).toBe(false);

    // Native prevented dismissal (iOS swipe / Android FormSheet Back) + Activity BackHandler in same tick -> 1 Alert
    act(() => {
      editScreen.button("Native dismiss Review")!.click();
      editScreen.triggerBack();
    });
    expect(editSheet.getAttribute("data-is-open")).toBe("true");
    expect(editScreen.adapter.closeDetail).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [editTitle, , editButtons] = mocks.alert.mock.calls[0] as [
      string,
      string,
      Array<{ text: string; style?: string; onPress?: () => void }>,
    ];
    expect(editTitle).toBe("Discard unsaved changes?");
    expect(contentInput.value).toBe("# Review - unsaved edits");

    // Stale Alert guard: if the detail changes before "Discard" is pressed, stale Discard does nothing
    const otherDetail: SkillsManagerSnapshot = {
      ...skillsManagerFixture.inventory,
      detail:
        skillsManagerFixture.inventory.detail?.kind === "inventory"
          ? {
              ...skillsManagerFixture.inventory.detail,
              binding: {
                ...skillsManagerFixture.inventory.detail.binding!,
                revision: "rev-2",
              },
            }
          : skillsManagerFixture.inventory.detail,
    };
    act(() => editScreen.publish(otherDetail));
    act(() => editButtons.find((b) => b.style === "destructive")?.onPress?.());
    expect(editScreen.adapter.closeDetail).not.toHaveBeenCalled();

    // Reopen exact same inventory detail cleanly (Item 5: no stale dirty flag)
    act(() => editScreen.publish({ ...skillsManagerFixture.inventory, detail: null }));
    act(() => editScreen.publish(skillsManagerFixture.inventory));
    const reopenedSheet = editScreen.container.querySelector('[data-sheet="true"]')!;
    expect(reopenedSheet.getAttribute("data-prevent-native-dismiss")).toBe("false");
    await editScreen.press("Native dismiss Review");
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(editScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);

    // 2. Create skill sheet: header Close / native swipe prompts with enabled header Close
    mocks.alert.mockReset();
    using createScreen = mountView(skillsManagerFixture.savedWorktree);
    await createScreen.press("New skill");
    const nameInput = createScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill name"]',
    )!;
    typeValue(nameInput, "my-unsaved-skill");
    const createSheet = createScreen.container.querySelector('[data-sheet="true"]')!;
    expect(createSheet.getAttribute("data-dismiss-disabled")).toBe("false");
    expect(createSheet.getAttribute("data-prevent-native-dismiss")).toBe("true");
    await createScreen.press("Close New skill");
    expect(createScreen.container.querySelector('[data-sheet="true"]')).not.toBeNull();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [createTitle, , createButtons] = mocks.alert.mock.calls[0] as [
      string,
      string,
      Array<{ text: string; style?: string; onPress?: () => void }>,
    ];
    expect(createTitle).toBe("Discard new skill?");
    expect(nameInput.value).toBe("my-unsaved-skill");
    act(() => createButtons.find((b) => b.style === "destructive")?.onPress?.());
    expect(createScreen.container.querySelector('[data-sheet="true"]')).toBeNull();
  });

  it("shows above-detail receipts for Save and all Delete outcomes, freezes Save while in flight, and transitions Create to Result view with opt-in pin", async () => {
    const typeValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // 1. Save in-flight freeze + receipt surviving detail teardown
    let resolveSave!: (res: { ok: true; value: undefined }) => void;
    using saveScreen = mountView(skillsManagerFixture.inventory);
    saveScreen.adapter.saveFile.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    await saveScreen.press("Edit");
    const editor = saveScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill file content"]',
    )!;
    typeValue(editor, "# Review updated");
    act(() => {
      saveScreen.button("Save")!.click();
    });
    expect(editor.disabled).toBe(true);
    expect(
      saveScreen.container
        .querySelector('[data-sheet="true"]')
        ?.getAttribute("data-dismiss-disabled"),
    ).toBe("true");
    // Attempted dismiss while in flight is ignored
    expect(saveScreen.triggerBack()).toBe(true);
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(saveScreen.adapter.closeDetail).not.toHaveBeenCalled();
    await act(async () => {
      resolveSave({ ok: true, value: undefined });
      await Promise.resolve();
      saveScreen.publish({ ...skillsManagerFixture.inventory, detail: null });
    });
    expect(saveScreen.container.textContent).toContain("Saved Review.");

    // 2. All 5 Delete result receipts survive detail close
    const deleteCases = [
      {
        value: { deleted: false, filePath: "/repo/SKILL.md", remaining: "none" as const },
        expected: "Review was not deleted.",
      },
      {
        value: {
          deleted: true,
          filePath: "/repo/SKILL.md",
          remaining: "none" as const,
          pinError: "conflict",
        },
        expected: "Deleted file on disk, but pins were not updated",
      },
      {
        value: { deleted: true, filePath: "/repo/SKILL.md", remaining: "some" as const },
        expected: "Deleted Review. Pin kept because another copy remains.",
      },
      {
        value: { deleted: true, filePath: "/repo/SKILL.md", remaining: "unknown" as const },
        expected: "Deleted Review. Pin kept because remaining copies could not be confirmed.",
      },
      {
        value: { deleted: true, filePath: "/repo/SKILL.md", remaining: "none" as const },
        expected: "Deleted Review.",
      },
    ];
    for (const deleteCase of deleteCases) {
      using delScreen = mountView(skillsManagerFixture.inventory);
      delScreen.adapter.deleteFile.mockResolvedValue({ ok: true, value: deleteCase.value });
      await delScreen.press("Delete");
      await delScreen.press("Confirm delete");
      act(() => delScreen.publish({ ...skillsManagerFixture.inventory, detail: null }));
      expect(delScreen.container.textContent).toContain(deleteCase.expected);
    }

    // 3. Create sheet: pin starts false (opt-in), freezes while submitting, moves to ResultView on !discovered, and re-arms dirty guard on Create another
    mocks.serverConfig = {
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: "codex",
          enabled: true,
          displayName: "Codex",
        },
      ],
    };
    let resolveCreate!: (res: {
      ok: true;
      value: { name: string; discovered: boolean; pinned: boolean };
    }) => void;
    using createScreen = mountView(skillsManagerFixture.savedWorktree);
    createScreen.adapter.createSkill.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    await createScreen.press("New skill");
    const pinSwitch = createScreen.container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Pin after creating"]',
    )!;
    expect(pinSwitch.getAttribute("aria-checked")).toBe("false");
    const nameField = createScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill name"]',
    )!;
    typeValue(nameField, "draft-skill");
    act(() => {
      createScreen.button("Create skill")!.click();
    });
    expect(nameField.disabled).toBe(true);
    expect(createScreen.container.textContent).toContain("Creating skill…");
    expect(
      createScreen.container
        .querySelector('[data-sheet="true"]')
        ?.getAttribute("data-dismiss-disabled"),
    ).toBe("true");
    await act(async () => {
      resolveCreate({
        ok: true,
        value: { name: "draft-skill", discovered: false, pinned: false },
      });
      await Promise.resolve();
    });
    expect(createScreen.adapter.createSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: "draft-skill" }),
      false,
    );
    expect(createScreen.container.textContent).toContain(
      "Created draft-skill, but the provider does not list it yet.",
    );
    expect(createScreen.button("Done")).toBeDefined();
    await createScreen.press("Create another");
    const freshNameField = createScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill name"]',
    )!;
    expect(freshNameField.value).toBe("");
    typeValue(freshNameField, "second-skill");
    await createScreen.press("Close New skill");
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    mocks.serverConfig = null;
  });

  it("keeps the Sheet presented when stepping back from Registered checkout or T3 instructions section, and supports Refresh/Retry, Local review details, and typed labels", async () => {
    // Item 6: Registered checkout opened from Package tools keeps Sheet isOpen="true" on header Close / native dismiss / Back
    const checkoutDetail =
      skillsManagerFixture.checkout.detail?.kind === "checkout"
        ? skillsManagerFixture.checkout.detail
        : null;
    const registeredCheckoutFromTools: SkillsManagerSnapshot = {
      ...skillsManagerFixture.local,
      packageTools: true,
      detail: {
        kind: "checkout",
        registered: true,
        path: "/repo",
        pin: checkoutDetail!.pin,
      },
    };
    using regScreen = mountView(registeredCheckoutFromTools);
    await regScreen.press("Close Registered checkout");
    expect(regScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);
    expect(regScreen.adapter.closePackageTools).not.toHaveBeenCalled();
    expect(
      regScreen.container.querySelector('[data-sheet="true"]')?.getAttribute("data-is-open"),
    ).toBe("true");
    act(() => regScreen.publish({ ...registeredCheckoutFromTools, detail: null }));
    expect(
      regScreen.container.querySelector('[data-sheet="true"]')?.getAttribute("data-is-open"),
    ).toBe("true");
    expect(regScreen.container.querySelector('[data-sheet="true"]')?.textContent).toContain(
      "Local Package tools",
    );
    await regScreen.press("Close Package tools");
    expect(regScreen.adapter.closePackageTools).toHaveBeenCalledTimes(1);

    // Item 10: T3 instructions section Back returns to sections list without closing Sheet, plus Refresh & error Retry
    const instructionsWithSection: SkillsManagerSnapshot = {
      ...skillsManagerFixture.instructions,
      detail: {
        kind: "instructions",
        value: {
          driver: ProviderDriverKind.make("codex"),
          source: "live",
          sections: [
            {
              id: "base",
              channel: "system",
              conditions: [],
              text: "Follow strict rules",
              utf8Bytes: 19,
            },
          ],
        },
      },
    };
    using instrScreen = mountView(instructionsWithSection);
    const sheetRefreshBtn = [
      ...instrScreen.container.querySelectorAll('[data-sheet="true"] button'),
    ].find((b) => b.textContent?.trim() === "Refresh") as HTMLButtonElement | undefined;
    expect(sheetRefreshBtn).toBeDefined();
    await act(async () => sheetRefreshBtn!.click());
    expect(instrScreen.adapter.openInstructions).toHaveBeenCalledTimes(1);
    const sectionBtn = [...instrScreen.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("19"),
    );
    expect(sectionBtn).toBeDefined();
    act(() => sectionBtn!.click());
    expect(instrScreen.container.textContent).toContain("Follow strict rules");
    await instrScreen.press("Native dismiss T3 instructions");
    expect(instrScreen.adapter.closeDetail).not.toHaveBeenCalled();
    expect(
      instrScreen.container.querySelector('[data-sheet="true"]')?.getAttribute("data-is-open"),
    ).toBe("true");
    expect(instrScreen.container.textContent).not.toContain("Follow strict rules");

    // Instructions error Retry
    using retryInstrScreen = mountView(skillsManagerFixture.savedWorktree);
    await retryInstrScreen.press("T3 instructions");
    act(() => retryInstrScreen.publish(skillsManagerFixture.error));
    await retryInstrScreen.press("Retry");
    expect(retryInstrScreen.adapter.openInstructions).toHaveBeenCalledTimes(2);

    // Item 8: Local selection review renders changes, conflicts, blockedMcp, and Discard review
    const localDetail =
      skillsManagerFixture.local.detail?.kind === "local"
        ? skillsManagerFixture.local.detail
        : null;
    const localWithReview: SkillsManagerSnapshot = {
      ...skillsManagerFixture.local,
      detail: {
        ...localDetail!,
        review: {
          entries: [
            {
              packageId: localDetail!.ref.packageId,
              revisionId: localDetail!.ref.revisionId,
            },
          ],
          preview: {
            projectId: ProjectId.make("project-1"),
            baseGeneration: 1,
            changes: [
              {
                change: "added",
                packageId: localDetail!.ref.packageId,
                componentId: LibraryComponentId.make("review"),
                fromRevisionId: null,
                toRevisionId: localDetail!.ref.revisionId,
              },
            ],
            conflicts: [
              {
                _tag: "ExposedNameCollision",
                kind: "skill",
                exposedName: "review",
                components: [
                  {
                    packageId: localDetail!.ref.packageId,
                    componentId: LibraryComponentId.make("review"),
                  },
                ],
              },
            ],
            blockedMcp: [
              {
                packageId: localDetail!.ref.packageId,
                revisionId: localDetail!.ref.revisionId,
                componentId: LibraryComponentId.make("mcp-a"),
                reason: "broker-required",
              },
            ],
            locked: [],
          },
        },
      },
    };
    using reviewScreen = mountView(localWithReview);
    expect(reviewScreen.container.textContent).toContain("Added · review-kit/review");
    expect(reviewScreen.container.textContent).toContain("skill/review: review-kit/review");
    expect(reviewScreen.container.textContent).toContain(
      "Requires MCP broker (off in this release)",
    );
    expect(reviewScreen.button("Save selection")?.disabled).toBe(true);
    await reviewScreen.press("Discard review");
    expect(reviewScreen.adapter.openDetail).toHaveBeenCalledWith(localDetail!.ref);

    // Item 12: Typed file status, truncated without hasMore ("Limited results"), and compareHead="removed"
    const forbiddenInventory: SkillsManagerSnapshot = {
      ...skillsManagerFixture.inventory,
      sources: [
        {
          id: "inventory",
          label: "Inventory",
          status: "truncated",
          hasMore: false,
          stale: false,
        },
      ],
      detail:
        skillsManagerFixture.inventory.detail?.kind === "inventory"
          ? {
              ...skillsManagerFixture.inventory.detail,
              content: null,
              status: "forbidden",
            }
          : skillsManagerFixture.inventory.detail,
    };
    using labelsScreen = mountView(forbiddenInventory);
    expect(labelsScreen.container.textContent).toContain("Limited results");
    expect(labelsScreen.container.textContent).toContain(
      "Filesystem read permission is required to view this file.",
    );

    using removedHeadScreen = mountView(skillsManagerFixture.coalesced);
    removedHeadScreen.adapter.compareHead.mockReturnValue("removed");
    act(() => removedHeadScreen.publish({ ...skillsManagerFixture.coalesced }));
    expect(removedHeadScreen.container.textContent).toContain("Removed in head revision");
  });
});

describe("useSkillsManager three-state visibility and deep-link intent", () => {
  it("keeps editable subtrees mounted on suspended transitions and tracks visibility, context, and deep-link re-seeding", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const stub = makeStubAdapter(skillsManagerFixture.savedWorktree);
    mocks.createSkillsManager.mockReset().mockReturnValue(stub.adapter);
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);

    const baseContext: SkillsLaunchContext = {
      environmentId: EnvironmentId.make("host"),
      savedThreadId: ThreadId.make("thread"),
      draftProjectId: null,
      isScratch: false,
    };

    function Host(props: {
      readonly context: typeof baseContext;
      readonly visible?: boolean;
      readonly localPackageFilter?: LibraryPackageId | null;
      readonly teamScope?: ConnectRegistryScope;
    }) {
      const { snapshot, visibility, setCreateSheetOpen } = useSkillsManager({
        context: props.context,
        visible: props.visible,
        localPackageFilter: props.localPackageFilter,
        teamScope: props.teamScope,
      });
      const [draftText, setDraftText] = useState("");
      return (
        <div data-visibility={visibility}>
          <span>{snapshot.tab}</span>
          {snapshot.detail !== null ? (
            <input
              aria-label="Retained draft"
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
            />
          ) : null}
          <button data-create-toggle="open" onClick={() => setCreateSheetOpen(true)} />
          <button data-create-toggle="close" onClick={() => setCreateSheetOpen(false)} />
        </div>
      );
    }

    const renderState = (state: {
      focused?: boolean;
      appActive?: boolean;
      tabActive?: boolean;
      headerOnly?: boolean;
      paneRole?: "sidebar" | "content" | "inspector" | null;
      primaryPresented?: boolean;
      inspectorVisible?: boolean;
      visible?: boolean;
      context?: typeof baseContext;
      localPackageFilter?: LibraryPackageId | null;
      teamScope?: ConnectRegistryScope;
    }) => {
      mocks.focused = state.focused ?? true;
      mocks.appActive = state.appActive ?? true;
      mocks.paneRole = state.paneRole ?? null;
      const tabActive = state.tabActive ?? true;
      act(() => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NativeWorkspaceTabActivityContext
              value={{ active: tabActive, isActive: () => tabActive, headerOnly: state.headerOnly }}
            >
              <NativePrimaryColumnContext
                value={
                  state.primaryPresented === undefined
                    ? null
                    : {
                        presented: state.primaryPresented,
                        selectedThreadKey: null,
                        selectedPullRequestKey: null,
                        selectedIssueKey: null,
                      }
                }
              >
                <NativeWorkspaceInspectorContext
                  value={{
                    content: undefined,
                    visible: state.inspectorVisible ?? false,
                    columnSupported: true,
                    sheetOpen: false,
                  }}
                >
                  <Host
                    context={state.context ?? baseContext}
                    visible={state.visible}
                    localPackageFilter={state.localPackageFilter}
                    teamScope={state.teamScope}
                  />
                </NativeWorkspaceInspectorContext>
              </NativePrimaryColumnContext>
            </NativeWorkspaceTabActivityContext>
          </RegistryContext.Provider>,
        );
      });
    };

    // 1. Starts off-screen (blurred): setVisible(false) only, zero setVisible(true) calls.
    renderState({ focused: false });
    expect(mocks.createSkillsManager).toHaveBeenCalledTimes(1);
    expect(stub.adapter.setVisible.mock.calls).toEqual([[false]]);

    // 2. Focuses on screen -> visible; deep-link localPackageFilter applied once.
    const pkgFilter = LibraryPackageId.make("review-kit");
    renderState({ focused: true, localPackageFilter: pkgFilter });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[false], [true]]);
    expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledTimes(1);
    expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledWith(pkgFilter);

    // 3. App backgrounds with NO detail open -> suspended, withdraws demand; resumes and preserves route filter if cleared.
    renderState({ focused: true, appActive: false, localPackageFilter: pkgFilter });
    expect(container.querySelector("[data-visibility]")?.getAttribute("data-visibility")).toBe(
      "suspended",
    );
    expect(stub.adapter.setVisible.mock.calls.at(-1)).toEqual([false]);
    renderState({ focused: true, appActive: true, localPackageFilter: pkgFilter });
    expect(stub.adapter.setVisible.mock.calls.at(-1)).toEqual([true]);
    expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledTimes(2);

    // 4. Open an inventory detail and type in the editable subtree: blur, inactive tab, temporary headerOnly, background, and split-pane collapse ALL suspend without closing or unmounting the draft!
    act(() => stub.publish(skillsManagerFixture.inventory));
    const draftInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Retained draft"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(draftInput, "keep-me-across-suspend");
      draftInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const callsBeforeSuspend = stub.adapter.setVisible.mock.calls.length;
    renderState({ focused: false, appActive: true, localPackageFilter: pkgFilter });
    expect(container.querySelector("[data-visibility]")?.getAttribute("data-visibility")).toBe(
      "suspended",
    );
    renderState({ focused: true, tabActive: false, localPackageFilter: pkgFilter });
    renderState({ focused: true, headerOnly: true, localPackageFilter: pkgFilter });
    renderState({ focused: true, appActive: false, localPackageFilter: pkgFilter });
    renderState({
      focused: true,
      appActive: true,
      paneRole: "sidebar",
      primaryPresented: false,
      localPackageFilter: pkgFilter,
    });
    expect(stub.adapter.setVisible.mock.calls).toHaveLength(callsBeforeSuspend);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Retained draft"]')).toBe(
      draftInput,
    );
    expect(draftInput.value).toBe("keep-me-across-suspend");

    // 5. Explicit close (sheetOpen=false) -> hidden and calls setVisible(false).
    renderState({ visible: false, localPackageFilter: pkgFilter });
    expect(container.querySelector("[data-visibility]")?.getAttribute("data-visibility")).toBe(
      "hidden",
    );
    expect(stub.adapter.setVisible.mock.calls.at(-1)).toEqual([false]);

    // 6. Create sheet open also survives app backgrounding.
    act(() => stub.publish(skillsManagerFixture.savedWorktree));
    renderState({ focused: true, appActive: true, visible: true });
    act(() => container.querySelector<HTMLButtonElement>('[data-create-toggle="open"]')!.click());
    const callsWithCreateOpen = stub.adapter.setVisible.mock.calls.length;
    renderState({ focused: true, appActive: false, visible: true });
    expect(stub.adapter.setVisible.mock.calls).toHaveLength(callsWithCreateOpen);
    act(() => container.querySelector<HTMLButtonElement>('[data-create-toggle="close"]')!.click());
    expect(stub.adapter.setVisible.mock.calls.at(-1)).toEqual([false]);

    // 7. Context update forwards setContext once; identical context does not re-fire.
    const nextContext = {
      ...baseContext,
      savedThreadId: null,
      draftProjectId: ProjectId.make("project-2"),
    };
    renderState({ focused: true, appActive: true, context: nextContext });
    renderState({ focused: true, appActive: true, context: { ...nextContext } });
    expect(stub.adapter.setContext).toHaveBeenCalledTimes(1);

    // 8. Unmount disposes cleanly.
    act(() => root.unmount());
    expect(stub.adapter.dispose).toHaveBeenCalledTimes(1);
    registry.dispose();
  });

  it.each([
    ["sheetOpen=false -> hidden", { sheetOpen: false }, "hidden"],
    ["mounted focused=false -> suspended", { focused: false }, "suspended"],
    [
      "mounted focused=false with native overlayPresented -> visible",
      { focused: false, overlayPresented: true },
      "visible",
    ],
    ["mounted tabActive=false -> suspended", { tabActive: false }, "suspended"],
    [
      "headerOnly prewarm (hasOpened=false) -> hidden",
      { headerOnly: true, hasOpened: false },
      "hidden",
    ],
    [
      "headerOnly retained (hasOpened=true) -> suspended",
      { headerOnly: true, hasOpened: true },
      "suspended",
    ],
    [
      "detail open + appActive=false -> suspended",
      { detailOpen: true, appActive: false, hasOpened: true },
      "suspended",
    ],
    [
      "detail open + split hidden (no overlay) -> suspended",
      { detailOpen: true, paneRole: "sidebar" as const, primaryColumnPresented: false },
      "suspended",
    ],
    [
      "detail open + split hidden (overlayPresented) -> visible",
      {
        detailOpen: true,
        paneRole: "sidebar" as const,
        primaryColumnPresented: false,
        overlayPresented: true,
      },
      "visible",
    ],
    [
      "no detail + appActive=false (hasOpened=false) -> hidden",
      { appActive: false, hasOpened: false },
      "hidden",
    ],
    [
      "no detail + appActive=false (hasOpened=true) -> suspended",
      { appActive: false, hasOpened: true },
      "suspended",
    ],
    [
      "sidebar primaryColumnPresented=false -> suspended",
      { paneRole: "sidebar" as const, primaryColumnPresented: false },
      "suspended",
    ],
    [
      "sidebar primaryColumnPresented=true even if nav unfocused -> visible",
      { focused: false, paneRole: "sidebar" as const, primaryColumnPresented: true },
      "visible",
    ],
    [
      "sidebar primaryColumnPresented=null -> visible",
      { paneRole: "sidebar" as const, primaryColumnPresented: null },
      "visible",
    ],
    [
      "inspector hidden (retained) -> suspended",
      { paneRole: "inspector" as const, inspectorVisible: false, hasOpened: true },
      "suspended",
    ],
    [
      "inspector hidden (unopened) -> hidden",
      { paneRole: "inspector" as const, inspectorVisible: false, hasOpened: false },
      "hidden",
    ],
    [
      "inspector visible -> visible",
      { paneRole: "inspector" as const, inspectorVisible: true },
      "visible",
    ],
    [
      "content/null pane visible even when inspector closed -> visible",
      { paneRole: "content" as const, inspectorVisible: false },
      "visible",
    ],
  ] as const)("computeSkillsVisibility truth table: %s", (_label, overrides, expected) => {
    const base = {
      sheetOpen: true,
      hasOpened: true,
      focused: true,
      appActive: true,
      tabActive: true,
      headerOnly: false,
      paneRole: null as "sidebar" | "content" | "inspector" | null,
      primaryColumnPresented: null as boolean | null,
      inspectorVisible: false,
      overlayPresented: false,
      detailOpen: false,
    };
    expect(computeSkillsVisibility({ ...base, ...overrides })).toBe(expected);
  });
});

describe("resolveLibraryDeepLinkParams", () => {
  it("routes bare Library links to Local Package tools and maps legacy tab=skills&packageId to library", () => {
    expect(resolveLibraryDeepLinkParams(undefined)).toEqual({
      environmentId: undefined,
      draftProjectId: undefined,
      localPackageFilter: undefined,
      teamScope: undefined,
      requestedTab: "library",
      packageTools: true,
    });
    expect(
      resolveLibraryDeepLinkParams({
        tab: "connect",
        scope: "team:00000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({
      requestedTab: "connect",
      packageTools: true,
      teamScope: "team:00000000-0000-4000-8000-000000000001",
    });
    expect(resolveLibraryDeepLinkParams({ tab: "skills", packageId: "review-kit" })).toMatchObject({
      requestedTab: "library",
      packageTools: false,
      localPackageFilter: "review-kit",
    });
  });

  it("normalizes SettingsLibrary deep links into SettingsSkills via restoreSettingsLinkState and settingsLinkAction", () => {
    const restored = restoreSettingsLinkState(
      { routes: [{ name: "SettingsLibrary", params: { tab: "connect" } }] },
      undefined,
      true,
    );
    expect(restored?.routes).toEqual([
      { name: "Settings" },
      {
        name: "SettingsSkills",
        params: {
          environmentId: undefined,
          draftProjectId: undefined,
          localPackageFilter: undefined,
          teamScope: undefined,
          requestedTab: "connect",
          packageTools: true,
        },
      },
    ]);

    const current = {
      key: "root-stack",
      index: 0,
      routeNames: ["Home", "Settings", "SettingsSkills"],
      routes: [{ key: "home-1", name: "Home" }],
      stale: false as const,
      type: "stack",
    };
    const action = settingsLinkAction(
      { routes: [{ name: "SettingsLibrary", params: { packageId: "pkg-a" } }] },
      current,
    );
    expect(action?.payload.routes.at(-1)).toEqual({
      name: "SettingsSkills",
      params: {
        environmentId: undefined,
        draftProjectId: undefined,
        localPackageFilter: "pkg-a",
        teamScope: undefined,
        requestedTab: "library",
        packageTools: true,
      },
    });
  });
});
