import { RegistryContext } from "@effect/atom-react";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { skillsManagerFixture } from "@t3tools/client-runtime/state/skillsManager.fixture";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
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
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    title,
    children,
    dismissDisabled,
    onClose,
  }: {
    title: string;
    children?: ReactNode;
    dismissDisabled?: boolean;
    onClose: () => void;
  }) => (
    <section
      data-sheet="true"
      data-dismiss-disabled={dismissDisabled ? "true" : "false"}
      aria-label={title}
    >
      <h1>{title}</h1>
      <button aria-label={`Close ${title}`} onClick={onClose}>
        Close sheet
      </button>
      {children}
    </section>
  ),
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
    compareHead: vi.fn(() => "unknown" as const),
    loadPackageHistory: vi.fn(() => ok),
    openPins: vi.fn(() => ok),
    openInstructions: vi.fn(() => ok),
    openCheckout: vi.fn(() => ok),
    setPins: vi.fn(() => ok),
    createSkill: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        value: { name: "new-skill", discovered: true, pinned: true },
      }),
    ),
    saveFile: vi.fn(() => ok),
    deleteFile: vi.fn(() =>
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
      expect(sheet?.textContent).toContain("codex (codex) · review · winner");
      expect(sheet?.textContent).toContain("Pin key: review");
      expect(screen.button("Edit")?.disabled).toBe(false);
      expect(screen.button("Delete")?.disabled).toBe(false);
    },
    instructions(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("T3 instructions");
      expect(sheet?.textContent).toContain("codex");
      expect(sheet?.textContent).toContain("No T3 instructions for this thread.");
    },
    checkout(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Active checkout (read-only)");
      expect(sheet?.textContent).toContain("/worktree");
      expect(sheet?.textContent).toContain("Status: missing");
      const writeButton = screen.button("Write lock");
      expect(writeButton?.disabled).toBe(true);
      expect(writeButton?.getAttribute("aria-description")).toContain("read-only");
    },
    coalesced(screen) {
      expect(screen.container.textContent).toContain("Remote Review");
      expect(screen.container.textContent).toContain("Personal");
      expect(screen.container.textContent).toContain("QA Team");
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
      expect(sheet?.textContent).toContain("Status: missing");
      expect(screen.button("Preview selection")?.disabled).toBe(false);
      expect(screen.button("Publish to Personal")?.disabled).toBe(false);
      expect(sheet?.querySelector('[data-selectable="true"]')).not.toBeNull();
    },
    publish(screen) {
      const sheet = screen.container.querySelector('[data-sheet="true"]');
      expect(sheet?.textContent).toContain("Review publish");
      expect(sheet?.textContent).toContain("Source: host · Space: private");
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

  it("supports pin/unpin on unlocked pins detail, Local Package tools reuse, and Create skill back dismissal", async () => {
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

    const localTools: SkillsManagerSnapshot = {
      ...skillsManagerFixture.local,
      detail: null,
      packageTools: true,
    };
    using localToolsScreen = mountView(localTools);
    const sheet = localToolsScreen.container.querySelector('[data-sheet="true"]');
    expect(sheet?.querySelector('[data-package-tool="project-library"]')).not.toBeNull();
    expect(sheet?.querySelector('[data-package-tool="checkout-pin"]')).not.toBeNull();
    expect(sheet?.querySelector('[data-package-tool="mcp-author"]')).not.toBeNull();
    expect(localToolsScreen.triggerBack()).toBe(true);
    expect(localToolsScreen.adapter.closePackageTools).toHaveBeenCalledTimes(1);

    const localRef =
      skillsManagerFixture.local.detail?.kind === "local"
        ? skillsManagerFixture.local.detail.ref
        : null;
    const localPackageDetail: SkillsManagerSnapshot = {
      ...skillsManagerFixture.local,
      packageTools: true,
      detail: {
        kind: "package",
        target: { kind: "local", ref: localRef },
        revisions: [],
        actions: [],
        nextCursor: null,
        error: null,
      },
    };
    using localRefToolsScreen = mountView(localPackageDetail);
    expect(
      localRefToolsScreen.container.querySelector('[data-package-tool="registry-publish"]'),
    ).not.toBeNull();

    using createScreen = mountView(skillsManagerFixture.savedWorktree);
    await createScreen.press("New skill");
    expect(createScreen.container.querySelector('[data-sheet="true"]')?.textContent).toContain(
      "Create skill",
    );
    expect(createScreen.triggerBack()).toBe(true);
    expect(createScreen.container.querySelector('[data-sheet="true"]')).toBeNull();
  });

  it("asks before discarding unsaved text on system back for both file edit and Create skill sheets", async () => {
    const typeValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // 1. Inventory skill file editor with unsaved edits
    using editScreen = mountView(skillsManagerFixture.inventory);
    await editScreen.press("Edit");
    const contentInput = editScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill file content"]',
    )!;
    typeValue(contentInput, "# Review - unsaved edits");
    expect(
      editScreen.container
        .querySelector('[data-sheet="true"]')
        ?.getAttribute("data-dismiss-disabled"),
    ).toBe("true");
    expect(editScreen.triggerBack()).toBe(true);
    expect(editScreen.adapter.closeDetail).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    const [editTitle, , editButtons] = mocks.alert.mock.calls[0] as [
      string,
      string,
      Array<{ text: string; style?: string; onPress?: () => void }>,
    ];
    expect(editTitle).toBe("Discard unsaved changes?");
    // Choosing "Keep editing" preserves the draft and keeps the detail open
    expect(contentInput.value).toBe("# Review - unsaved edits");
    // Choosing "Discard" closes the detail
    act(() => editButtons.find((b) => b.style === "destructive")?.onPress?.());
    expect(editScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);

    // 2. Create skill sheet with unsaved text
    using createScreen = mountView(skillsManagerFixture.savedWorktree);
    await createScreen.press("New skill");
    const nameInput = createScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill name"]',
    )!;
    typeValue(nameInput, "my-unsaved-skill");
    expect(
      createScreen.container
        .querySelector('[data-sheet="true"]')
        ?.getAttribute("data-dismiss-disabled"),
    ).toBe("true");
    expect(createScreen.triggerBack()).toBe(true);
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
});

describe("useSkillsManager closed-means-silent visibility accounting", () => {
  it("tracks exact adapter calls across focus, blur, background, foreground, split pane visibility, open detail, and unmount", () => {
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

    function Host(props: { readonly context: typeof baseContext; readonly visible?: boolean }) {
      const { snapshot, setCreateSheetOpen } = useSkillsManager({
        context: props.context,
        visible: props.visible,
      });
      return (
        <div>
          <span>{snapshot.tab}</span>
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
                  <Host context={state.context ?? baseContext} visible={state.visible} />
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

    // 2. Focuses on screen -> visible.
    renderState({ focused: true });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[false], [true]]);

    // 3. App backgrounds with NO detail open -> hidden (withdraws demand).
    renderState({ focused: true, appActive: false });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[false], [true], [false]]);

    // 4. App foregrounds -> visible.
    renderState({ focused: true, appActive: true });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[false], [true], [false], [true]]);

    // 5. Hidden in split pane sidebar with NO detail open -> hidden.
    renderState({ focused: true, appActive: true, paneRole: "sidebar", primaryPresented: false });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[false], [true], [false], [true], [false]]);

    // 6. Shown in split pane sidebar -> visible.
    renderState({ focused: true, appActive: true, paneRole: "sidebar", primaryPresented: true });
    expect(stub.adapter.setVisible.mock.calls).toEqual([
      [false],
      [true],
      [false],
      [true],
      [false],
      [true],
    ]);

    // 7. Open an inventory detail: backgrounding or split-pane hiding must NOT call setVisible(false).
    act(() => stub.publish(skillsManagerFixture.inventory));
    const countWithDetailOpen = stub.adapter.setVisible.mock.calls.length;
    renderState({ focused: true, appActive: false });
    renderState({ focused: true, appActive: false, paneRole: "sidebar", primaryPresented: false });
    renderState({
      focused: true,
      appActive: false,
      paneRole: "inspector",
      inspectorVisible: false,
    });
    expect(stub.adapter.setVisible.mock.calls).toHaveLength(countWithDetailOpen);

    // 8. Leaving navigation focus while detail is open DOES hide.
    renderState({ focused: false, appActive: true });
    expect(stub.adapter.setVisible.mock.calls.at(-1)).toEqual([false]);

    // 9. Refocusing with Create sheet open also protects against app backgrounding.
    act(() => stub.publish(skillsManagerFixture.savedWorktree));
    renderState({ focused: true, appActive: true });
    act(() => container.querySelector<HTMLButtonElement>('[data-create-toggle="open"]')!.click());
    const countWithCreateOpen = stub.adapter.setVisible.mock.calls.length;
    renderState({ focused: true, appActive: false });
    expect(stub.adapter.setVisible.mock.calls).toHaveLength(countWithCreateOpen);
    act(() => container.querySelector<HTMLButtonElement>('[data-create-toggle="close"]')!.click());
    expect(stub.adapter.setVisible.mock.calls.at(-1)).toEqual([false]);

    // 10. Inactive workspace tab -> stays hidden (no redundant true).
    const trueCallsBeforeInactiveTab = stub.adapter.setVisible.mock.calls.filter(
      ([v]) => v === true,
    ).length;
    renderState({ focused: true, appActive: true, tabActive: false });
    expect(stub.adapter.setVisible.mock.calls.filter(([v]) => v === true)).toHaveLength(
      trueCallsBeforeInactiveTab,
    );

    // 11. Context update forwards setContext once; identical context does not re-fire.
    const nextContext = {
      ...baseContext,
      savedThreadId: null,
      draftProjectId: ProjectId.make("project-2"),
    };
    renderState({ focused: true, appActive: true, context: nextContext });
    renderState({ focused: true, appActive: true, context: { ...nextContext } });
    expect(stub.adapter.setContext).toHaveBeenCalledTimes(1);

    // 12. Unmount disposes cleanly.
    act(() => root.unmount());
    expect(stub.adapter.dispose).toHaveBeenCalledTimes(1);
    registry.dispose();
  });

  it("maps (focused, appActive, split-pane placement, sheetOpen, detailOpen) cleanly in computeSkillsVisibility", () => {
    const base = {
      sheetOpen: true,
      focused: true,
      appActive: true,
      tabActive: true,
      headerOnly: false,
      paneRole: null as "sidebar" | "content" | "inspector" | null,
      primaryColumnPresented: null as boolean | null,
      inspectorVisible: false,
      detailOpen: false,
    };

    // With no detail open: focus, sheetOpen, tabActive, headerOnly, appActive, and split-pane visibility all gate demand.
    expect(computeSkillsVisibility(base)).toBe(true);
    expect(computeSkillsVisibility({ ...base, sheetOpen: false })).toBe(false);
    expect(computeSkillsVisibility({ ...base, focused: false })).toBe(false);
    expect(computeSkillsVisibility({ ...base, tabActive: false })).toBe(false);
    expect(computeSkillsVisibility({ ...base, headerOnly: true })).toBe(false);
    expect(computeSkillsVisibility({ ...base, appActive: false })).toBe(false);
    expect(
      computeSkillsVisibility({ ...base, paneRole: "sidebar", primaryColumnPresented: false }),
    ).toBe(false);
    expect(
      computeSkillsVisibility({ ...base, paneRole: "sidebar", primaryColumnPresented: true }),
    ).toBe(true);
    expect(
      computeSkillsVisibility({ ...base, paneRole: "inspector", inspectorVisible: false }),
    ).toBe(false);
    expect(
      computeSkillsVisibility({ ...base, paneRole: "inspector", inspectorVisible: true }),
    ).toBe(true);

    // With a detail open: background/inactive and split-pane placement changes stay visible so unsaved input survives.
    const withDetail = { ...base, detailOpen: true };
    expect(computeSkillsVisibility({ ...withDetail, appActive: false })).toBe(true);
    expect(
      computeSkillsVisibility({
        ...withDetail,
        paneRole: "sidebar",
        primaryColumnPresented: false,
      }),
    ).toBe(true);
    expect(
      computeSkillsVisibility({ ...withDetail, paneRole: "inspector", inspectorVisible: false }),
    ).toBe(true);
    // Navigation blur, closing the hosting sheet, inactive tab, or headerOnly still hide.
    expect(computeSkillsVisibility({ ...withDetail, focused: false })).toBe(false);
    expect(computeSkillsVisibility({ ...withDetail, sheetOpen: false })).toBe(false);
    expect(computeSkillsVisibility({ ...withDetail, tabActive: false })).toBe(false);
    expect(computeSkillsVisibility({ ...withDetail, headerOnly: true })).toBe(false);
  });
});

describe("resolveLibraryDeepLinkParams", () => {
  it("routes bare Library links to Local Package tools and preserves tab/scope/package overrides", () => {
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
      requestedTab: undefined,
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
