import { RegistryContext } from "@effect/atom-react";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import type {
  SkillsFailure,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsUnavailable,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  skillsManagerFixture,
  skillsManagerFixtureResults,
} from "@t3tools/client-runtime/state/skillsManager.fixture";
import { EnvironmentId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { LibraryPackageId } from "@t3tools/contracts/library";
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
      hasCloudPublicConfig: true,
      backListeners,
      alert: vi.fn(),
      createSkillsManager: vi.fn(),
      environments: [] as ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly label: string;
        readonly connection: { readonly phase: string };
      }>,
      horizontalScrollUsed: false,
      screenScrollViewUsed: false,
      legendListWindowSize: 20,
      lastLegendListData: null as ReadonlyArray<unknown> | null,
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

vi.mock("@legendapp/list/react-native", () => ({
  LegendList: <T,>(props: {
    readonly data: ReadonlyArray<T>;
    readonly keyExtractor: (item: T, index: number) => string;
    readonly renderItem: (input: { item: T; index: number }) => ReactNode;
    readonly renderScrollComponent?: React.ComponentType<{
      readonly children?: ReactNode;
      readonly horizontal?: boolean;
    }>;
    readonly ListHeaderComponent?: ReactNode;
    readonly ListEmptyComponent?: ReactNode;
    readonly horizontal?: boolean;
  }) => {
    mocks.lastLegendListData = props.data;
    const windowed = props.data.slice(0, mocks.legendListWindowSize);
    const body = (
      <div
        data-testid="legend-list"
        data-total={String(props.data.length)}
        data-mounted={String(windowed.length)}
      >
        {props.ListHeaderComponent}
        {props.data.length === 0
          ? props.ListEmptyComponent
          : windowed.map((item, index) => (
              <div key={props.keyExtractor(item, index)} data-testid="legend-list-item">
                {props.renderItem({ item, index })}
              </div>
            ))}
      </div>
    );
    const ScrollComponent = props.renderScrollComponent;
    return ScrollComponent ? (
      <ScrollComponent horizontal={props.horizontal}>{body}</ScrollComponent>
    ) : (
      body
    );
  },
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
vi.mock("../cloud/publicConfig", () => ({
  hasCloudPublicConfig: () => mocks.hasCloudPublicConfig,
}));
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
    accessibilityHint,
    value,
    onChangeText,
    editable = true,
  }: {
    accessibilityLabel?: string;
    accessibilityHint?: string;
    value?: string;
    onChangeText?: (text: string) => void;
    editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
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
    accessibilityHint,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel?: string;
    accessibilityHint?: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (next: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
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
  ConnectRegistrySettings: (props: {
    readonly initialScope?: string | null | undefined;
    readonly enabled?: boolean | undefined;
  }) => (
    <div
      data-package-tool="connect-registry"
      data-initial-scope={props.initialScope ?? ""}
      data-enabled={props.enabled === false ? "false" : "true"}
    />
  ),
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
import { formatSkillsError, unavailableReasonLabel, type GtFn } from "./skillsReasonLabels";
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
    setSuspended: vi.fn(),
    revalidate: vi.fn(),
    setContext: vi.fn(),
    selectProject: vi.fn(),
    returnToGroup: vi.fn(),
    setTab: vi.fn(),
    setQuery: vi.fn(),
    setTeamScopes: vi.fn(),
    setTeamScope: vi.fn(),
    setLocalPackageFilter: vi.fn(),
    openPackageTools: vi.fn(),
    openLocalTools: vi.fn(),
    openConnectTools: vi.fn(),
    closePackageTools: vi.fn(),
    openDetail: vi.fn(),
    retryDetail: vi.fn(() => ok),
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
    addPin: vi.fn(() => ok),
    removePin: vi.fn(() => ok),
    togglePin: vi.fn(() => ok),
    turnOffPins: vi.fn(() => ok),
    resetPins: vi.fn(() => ok),
    clearPins: vi.fn(() => ok),
    createSkill: vi.fn<SkillsManagerAdapter["createSkill"]>(() =>
      Promise.resolve({
        ok: true as const,
        value: { name: "new-skill", discovered: true, pinned: false },
      }),
    ),
    saveFile: vi.fn<SkillsManagerAdapter["saveFile"]>(() => ok),
    deleteFile: vi.fn<SkillsManagerAdapter["deleteFile"]>(() =>
      Promise.resolve({
        ok: true as const,
        value: { deleted: true, filePath: "/repo/SKILL.md", remaining: "none" as const },
      }),
    ),
    rereadFile: vi.fn(() => ok),
    dismissFileReceipt: vi.fn(),
    createFilePath: vi.fn<SkillsManagerAdapter["createFilePath"]>(() => null),
    previewSelection: vi.fn(() => ok),
    previewSelectionIntent: vi.fn(() => ok),
    previewRemoveSelection: vi.fn(() => ok),
    discardSelectionReview: vi.fn(),
    commitSelection: vi.fn<SkillsManagerAdapter["commitSelection"]>(() => ok),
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
  mocks.lastLegendListData = null;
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

function typeValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const ALL_FIXTURE_KEYS = Object.keys(skillsManagerFixture) as Array<
  keyof typeof skillsManagerFixture
>;

const ALL_UNAVAILABLE_REASONS = Object.keys({
  busy: true,
  hidden: true,
  suspended: true,
  checking: true,
  stale: true,
  unavailable: true,
  unsupported: true,
  denied: true,
  "inactive-lane": true,
  "no-more": true,
  "signed-out": true,
  "no-public-config": true,
  unselected: true,
  "needs-project": true,
  "needs-pin-scope": true,
  "no-providers": true,
  "driver-mismatch": true,
  "needs-thread": true,
  "needs-detail": true,
  "needs-choice": true,
  "read-only": true,
  "paused-add": true,
  "policy-locked": true,
  "pin-limit": true,
  "invalid-pins": true,
  "no-pins": true,
  "already-inherited": true,
  "catalog-pending": true,
  "catalog-failed": true,
  "missing-copy": true,
  "no-review": true,
  "blocked-selection": true,
  "too-large": true,
  "already-selected": true,
  "not-applicable": true,
  "already-visible": true,
  "no-receipt": true,
  "no-earlier-results": true,
  "window-full": true,
  "lock-current": true,
  "lock-needs-inspection": true,
  "lock-unwritable": true,
  "not-selected": true,
} satisfies Record<SkillsUnavailable, true>) as SkillsUnavailable[];

const ALL_OPERATION_FAILURES = Object.keys({
  "operation-failed": true,
  "target-changed": true,
  offline: true,
  incompatible: true,
  "cursor-invalid": true,
  "cursor-expired": true,
  "snapshot-changed": true,
  "revision-gone": true,
  cancelled: true,
  "destination-denied": true,
  "target-unavailable": true,
  "project-unavailable": true,
  "revision-unavailable": true,
  "checkout-unavailable": true,
  "source-changed": true,
  "selection-stale": true,
  "lock-changed": true,
  "io-error": true,
  conflict: true,
  "already-exists": true,
  "invalid-name": true,
  "reduce-pins": true,
} satisfies Record<Exclude<SkillsFailure, SkillsUnavailable>, true>) as SkillsFailure[];

const FORBIDDEN_RAW_WIRE_SLUGS = [
  ...ALL_UNAVAILABLE_REASONS.filter((slug) => slug.includes("-") && slug !== "read-only"),
  ...ALL_OPERATION_FAILURES.filter((slug) => slug.includes("-")),
  "broker-required",
  "mcp-server",
  "partial-no-fs-read",
  "partial-pending",
  "partial-truncated",
  "index-too-large",
  "home-relative",
  "host-override",
  "windows-home",
  "server-relative",
  "kept-copy",
  "kept-unknown",
  "kept-not-deleted",
  "not-attempted",
  "not-discovered",
  "not-requested",
  "Space: private",
  "· winner",
];

describe("SkillsManagerView all-92 fixture and typed-reason coverage", () => {
  it("covers all 92 model snapshots and every closed reason/failure union member has a localized string", () => {
    expect(ALL_FIXTURE_KEYS).toHaveLength(92);
    const identityGt = ((text: string) => text) as unknown as GtFn;

    for (const reason of ALL_UNAVAILABLE_REASONS) {
      const label = unavailableReasonLabel(reason, identityGt);
      expect(label.trim().length, `unavailableReasonLabel(${reason})`).toBeGreaterThan(0);
      expect(label).not.toBe(reason);
    }
    for (const reason of ALL_OPERATION_FAILURES) {
      const label = formatSkillsError(reason, identityGt);
      expect(label.trim().length, `formatSkillsError(${reason})`).toBeGreaterThan(0);
      expect(label).not.toBe(reason);
    }
    for (const result of Object.values(skillsManagerFixtureResults)) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const label = formatSkillsError(result.error, identityGt);
        expect(label.trim().length).toBeGreaterThan(0);
        expect(label).not.toBe(result.error);
      }
    }
  });

  it.each(ALL_FIXTURE_KEYS)(
    "renders fixture snapshot %s cleanly via ScreenScrollView without raw wire slugs",
    (key) => {
      using screen = mountView(skillsManagerFixture[key], vi.fn());
      expect(mocks.screenScrollViewUsed).toBe(true);
      expect(mocks.horizontalScrollUsed).toBe(false);
      expect(mocks.lastLegendListData).toBe(skillsManagerFixture[key].rows);
      const renderedText = screen.container.textContent ?? "";
      for (const slug of FORBIDDEN_RAW_WIRE_SLUGS) {
        expect(renderedText, `raw wire slug "${slug}" leaked in fixture ${key}`).not.toContain(
          slug,
        );
      }
    },
  );
});

describe("SkillsManagerView virtualization at 1,000 rows", () => {
  it("bounds mounted rows via LegendList and preserves unchanged row array identity", () => {
    const templateRow = skillsManagerFixture.savedWorktree.rows[0]!;
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      ...templateRow,
      id: `row-${index}`,
      name: `Skill ${index}`,
    }));
    const thousandSnap: SkillsManagerSnapshot = {
      ...skillsManagerFixture.savedWorktree,
      rows,
    };
    using screen = mountView(thousandSnap);
    const list = screen.container.querySelector('[data-testid="legend-list"]')!;
    expect(list.getAttribute("data-total")).toBe("1000");
    expect(Number(list.getAttribute("data-mounted"))).toBeLessThanOrEqual(20);
    expect(screen.container.querySelectorAll('[data-testid="legend-list-item"]').length).toBe(20);
    expect(mocks.lastLegendListData).toBe(rows);
    expect(mocks.screenScrollViewUsed).toBe(true);
    expect(mocks.horizontalScrollUsed).toBe(false);
  });
});

describe("SkillsManagerView disabled capabilities, receipts, drafts, and conflict recovery", () => {
  it("states typed reasons visibly and via accessibilityHint on disabled controls", () => {
    using locked = mountView(skillsManagerFixture.lockedProjectReset, vi.fn());
    const unpinBtn = locked.button("Unpin different");
    expect(unpinBtn?.disabled).toBe(true);
    expect(unpinBtn?.getAttribute("aria-description")).toContain("Managed policy locks these pins");
    expect(locked.container.textContent).toContain("Managed policy locks these pins");
    expect(locked.button("Reset override")?.disabled).toBe(false);

    using inactive = mountView(skillsManagerFixture.inactiveContinuation);
    const loadMoreBtn = inactive.button("Load more from Local Library");
    expect(loadMoreBtn?.disabled).toBe(true);
    expect(loadMoreBtn?.getAttribute("aria-description")).toContain("Switch to this source's tab");
    expect(inactive.container.textContent).toContain("Switch to this source's tab");

    using full = mountView(skillsManagerFixture.windowFullHead);
    const continueBtn = full.button("Continue head");
    expect(continueBtn?.disabled).toBe(true);
    expect(continueBtn?.getAttribute("aria-description")).toContain("Result window is full");
    expect(full.container.textContent).toContain("Result window is full");

    using deniedCheckout = mountView(skillsManagerFixture.deniedCheckoutPin);
    expect(deniedCheckout.container.textContent).toContain(
      "Filesystem read permission is required to inspect this checkout lock.",
    );

    using tooLarge = mountView(skillsManagerFixture.publishTooLarge);
    const confirmPub = tooLarge.button("Confirm publish");
    expect(confirmPub?.disabled).toBe(true);
    expect(confirmPub?.getAttribute("aria-description")).toContain(
      "This revision exceeds Connect size limits.",
    );
    expect(tooLarge.container.textContent).toContain("This revision exceeds Connect size limits.");

    using noPinScope = mountView(skillsManagerFixture.creationWithoutPinScope);
    const createBtn = noPinScope.button("New skill");
    expect(createBtn?.disabled).toBe(false);
  });

  it("keeps file editor draft mounted across suspended, checking, stale, all three conflict recovery cases, and target-changed", async () => {
    using screen = mountView(skillsManagerFixture.inventory);
    await screen.press("Edit");
    const editor = screen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill file content"]',
    )!;
    const capturedTargetId = skillsManagerFixture.inventory.target.id;
    typeValue(editor, "# Review - draft kept across suspend and conflict");

    // 1. Suspended keeps exact mounted <input> node and draft text
    act(() => screen.publish(skillsManagerFixture.suspendedFile));
    expect(
      screen.container.querySelector<HTMLInputElement>('input[aria-label="Skill file content"]'),
    ).toBe(editor);
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");
    expect(screen.button("Save")?.disabled).toBe(true);
    expect(screen.container.textContent).toContain("Paused while this screen is in the background");

    // 2. Checking and Stale keep the draft mounted and show status banners
    act(() => screen.publish(skillsManagerFixture.checkingDetail));
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");
    expect(screen.container.textContent).toContain("Rechecking this item");

    act(() => screen.publish(skillsManagerFixture.staleDetail));
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");
    expect(screen.container.textContent).toContain("out of date");

    // 3. Conflict recovery case A: catalog-pending disables Reload copy with typed reason
    act(() => screen.publish(skillsManagerFixture.catalogPending));
    const pendingReload = screen.button("Reload copy");
    expect(pendingReload?.disabled).toBe(true);
    expect(pendingReload?.getAttribute("aria-description")).toContain(
      "Waiting for the skill catalog",
    );
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");

    // 4. Conflict recovery case B: catalog-failed disables Reload copy with typed reason
    act(() => screen.publish(skillsManagerFixture.catalogFailed));
    const failedReload = screen.button("Reload copy");
    expect(failedReload?.disabled).toBe(true);
    expect(failedReload?.getAttribute("aria-description")).toContain(
      "Skill catalog refresh failed",
    );
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");

    // 5. Conflict recovery case C: recoverableFileConflict enables Reload copy and calls rereadFile()
    act(() => screen.publish(skillsManagerFixture.recoverableFileConflict));
    const readyReload = screen.button("Reload copy");
    expect(readyReload?.disabled).toBe(false);
    await screen.press("Reload copy");
    expect(screen.adapter.rereadFile).toHaveBeenCalledTimes(1);
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");

    // 6. Save passes captured target.id and preserves draft on target-changed
    act(() => screen.publish(skillsManagerFixture.inventory));
    screen.adapter.saveFile.mockResolvedValue(skillsManagerFixtureResults.targetChanged);
    await screen.press("Save");
    expect(screen.adapter.saveFile).toHaveBeenCalledWith(
      "# Review - draft kept across suspend and conflict",
      capturedTargetId,
    );
    expect(editor.value).toBe("# Review - draft kept across suspend and conflict");
    expect(screen.container.textContent).toContain("Target machine or checkout changed");
  });

  it("renders Create sheet target, locations, path precision, opt-in pin, and preserves draft on target-changed", async () => {
    using screen = mountView(skillsManagerFixture.creationOptions);
    await screen.press("New skill");
    const sheet = screen.container.querySelector('[data-sheet="true"]')!;
    expect(sheet.textContent).toContain(
      skillsManagerFixture.creationOptions.target.environmentLabel,
    );
    expect(sheet.textContent).toContain("/worktree");
    expect(sheet.textContent).toContain("Exact destination path");

    const pinSwitch = screen.container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Pin after creating"]',
    )!;
    expect(pinSwitch.getAttribute("aria-checked")).toBe("false");

    const capturedTargetId = skillsManagerFixture.creationOptions.target.id;
    const nameField = screen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill name"]',
    )!;
    typeValue(nameField, "bound-skill");

    // Simulate active target drifting to a different machine while Create draft is open
    act(() =>
      screen.publish({
        ...skillsManagerFixture.creationOptions,
        target: {
          ...skillsManagerFixture.creationOptions.target,
          id: "other-target" as SkillsManagerSnapshot["target"]["id"],
          environmentLabel: "remote-box",
        },
      }),
    );
    expect(sheet.textContent).toContain("active machine or checkout changed");

    const targetChangedResult = skillsManagerFixtureResults.targetChanged;
    if (targetChangedResult.ok) throw new Error("Expected failed targetChanged fixture result");
    screen.adapter.createSkill.mockResolvedValue(targetChangedResult);
    await screen.press("Create skill");
    expect(screen.adapter.createSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: "bound-skill" }),
      false,
      capturedTargetId,
    );
    expect(nameField.value).toBe("bound-skill");
    expect(sheet.textContent).toContain("Target machine or checkout changed");

    // Path precision labels on host-override and windows fixtures (User folder)
    using overrideScreen = mountView(skillsManagerFixture.claudeHostOverride);
    await overrideScreen.press("New skill");
    await overrideScreen.press("User folder");
    expect(overrideScreen.container.textContent).toContain("configured directory override");

    using winScreen = mountView(skillsManagerFixture.windowsCreation);
    await winScreen.press("New skill");
    await winScreen.press("User folder");
    expect(winScreen.container.textContent).toContain("Windows user profile");
  });

  it("renders model-owned fileReceipt above detail even after detail closes and calls dismissFileReceipt", async () => {
    const receiptFixtures = [
      ["savedFileReceipt", "Saved review"],
      ["deletedKeptCopy", "Pin kept because another copy remains."],
      ["deletedUnknownCopies", "Pin kept because remaining copies could not be confirmed."],
      ["notDeletedReceipt", "review was not deleted"],
      ["undiscoveredCreateReceipt", "provider does not list it yet"],
      ["unrequestedCreatePin", "Created"],
    ] as const;

    for (const [fixtureKey, expectedSnippet] of receiptFixtures) {
      using screen = mountView(skillsManagerFixture[fixtureKey]);
      expect(screen.container.textContent).toContain(expectedSnippet);
      expect(screen.container.textContent).toContain(
        skillsManagerFixture[fixtureKey].fileReceipt!.targetLabel,
      );
      await screen.press("Dismiss");
      expect(screen.adapter.dismissFileReceipt).toHaveBeenCalledTimes(1);
    }

    // Delete confirmation names displayPath + cleanupTarget and calls parameterless deleteFile()
    using delScreen = mountView(skillsManagerFixture.inventory);
    await delScreen.press("Delete");
    expect(delScreen.container.textContent).toContain("Thread pins");
    await delScreen.press("Confirm delete");
    expect(delScreen.adapter.deleteFile).toHaveBeenCalledWith();
  });
});

describe("SkillsManagerView model commands, tools return, and native dismissal", () => {
  it("routes pins, row toggles, Local selection intents, Connect tools, retryDetail, returnToGroup, and setTeamScope through model commands", async () => {
    // Row pin switch
    using worktree = mountView(skillsManagerFixture.savedWorktree);
    const rowSwitch = worktree.container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Pin review"]',
    )!;
    act(() => rowSwitch.click());
    expect(worktree.adapter.togglePin).toHaveBeenCalledWith(
      skillsManagerFixture.savedWorktree.rows[0]!.ref,
      "review",
    );

    // Pins editor dedicated commands
    using envPins = mountView(skillsManagerFixture.environmentPins);
    await envPins.press("Turn all off");
    expect(envPins.adapter.clearPins).toHaveBeenCalledTimes(1);

    using driverPins = mountView(skillsManagerFixture.unlockedDriverPins);
    const pinInput = driverPins.container.querySelector<HTMLInputElement>(
      'input[aria-label="Add skill pin"]',
    )!;
    typeValue(pinInput, "lint");
    await driverPins.press("Pin");
    expect(driverPins.adapter.addPin).toHaveBeenCalledWith("lint");
    await driverPins.press("Turn off here");
    expect(driverPins.adapter.turnOffPins).toHaveBeenCalledTimes(1);

    // Local component vs whole selection + discardSelectionReview + commitSelection(target.id)
    using localReady = mountView(skillsManagerFixture.localReviewReady);
    await localReady.press("Save selection");
    expect(localReady.adapter.commitSelection).toHaveBeenCalledWith(
      skillsManagerFixture.localReviewReady.target.id,
    );
    await localReady.press("Discard review");
    expect(localReady.adapter.discardSelectionReview).toHaveBeenCalledTimes(1);

    using localComp = mountView(skillsManagerFixture.local);
    await localComp.press("Select whole package");
    expect(localComp.adapter.previewSelectionIntent).toHaveBeenCalledWith("whole");

    // Account-level Connect tools + Registered checkout stepping back while keeping Sheet open
    using acctTools = mountView(skillsManagerFixture.accountTools);
    expect(acctTools.container.textContent).toContain("WS Connect account");

    using regTools = mountView(skillsManagerFixture.registeredCheckoutTools);
    await regTools.press("Close Registered checkout");
    expect(regTools.adapter.closeDetail).toHaveBeenCalledTimes(1);
    expect(regTools.adapter.closePackageTools).not.toHaveBeenCalled();
    expect(
      regTools.container.querySelector('[data-sheet="true"]')?.getAttribute("data-is-open"),
    ).toBe("true");

    // Connect package tools passes toolsTarget.scope as initialScope and pauses demand when suspended
    using pkgTools = mountView(skillsManagerFixture.package);
    const registryEl = pkgTools.container.querySelector('[data-package-tool="connect-registry"]');
    expect(registryEl?.getAttribute("data-initial-scope")).toBe("private");
    expect(registryEl?.getAttribute("data-enabled")).toBe("true");
    act(() => pkgTools.publish({ ...skillsManagerFixture.package, suspended: true }));
    expect(
      pkgTools.container
        .querySelector('[data-package-tool="connect-registry"]')
        ?.getAttribute("data-enabled"),
    ).toBe("false");

    // In-place retryDetail on error detail
    using errScreen = mountView(skillsManagerFixture.error);
    const sheetRetryBtn = [
      ...errScreen.container.querySelectorAll('[data-sheet="true"] button'),
    ].find((b) => b.textContent?.trim() === "Retry") as HTMLButtonElement | undefined;
    expect(sheetRetryBtn).toBeDefined();
    await act(async () => sheetRetryBtn!.click());
    expect(errScreen.adapter.retryDetail).toHaveBeenCalledTimes(1);

    // Group returnToGroup
    using groupSel = mountView(skillsManagerFixture.groupProjectSelected);
    await groupSel.press("Change checkout");
    expect(groupSel.adapter.returnToGroup).toHaveBeenCalledTimes(1);

    // Team toggle through setTeamScope
    using coalesced = mountView(skillsManagerFixture.coalesced);
    await coalesced.press("QA Team");
    expect(coalesced.adapter.setTeamScope).toHaveBeenCalledWith(
      "team:00000000-0000-4000-8000-000000000001",
      false,
    );
  });

  it("intercepts dirty native dismissal, de-duplicates Back, guards stale Alerts, clears dirty on reopen, and steps back inside T3 instructions", async () => {
    using editScreen = mountView(skillsManagerFixture.inventory);
    await editScreen.press("Edit");
    const editor = editScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Skill file content"]',
    )!;
    typeValue(editor, "# Unsaved");
    const sheet = editScreen.container.querySelector('[data-sheet="true"]')!;
    expect(sheet.getAttribute("data-dismiss-disabled")).toBe("false");
    expect(sheet.getAttribute("data-prevent-native-dismiss")).toBe("true");

    act(() => {
      editScreen.button("Native dismiss Review")!.click();
      editScreen.triggerBack();
    });
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(editScreen.adapter.closeDetail).not.toHaveBeenCalled();

    // Clean reopen of exact same copy has no stale dirty flag
    act(() => editScreen.publish({ ...skillsManagerFixture.inventory, detail: null }));
    act(() => editScreen.publish(skillsManagerFixture.inventory));
    expect(
      editScreen.container
        .querySelector('[data-sheet="true"]')
        ?.getAttribute("data-prevent-native-dismiss"),
    ).toBe("false");
    await editScreen.press("Native dismiss Review");
    expect(editScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);

    // Instructions section Back steps back to list without closing Sheet
    const instrWithSection: SkillsManagerSnapshot = {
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
              text: "Strict rules text",
              utf8Bytes: 17,
            },
          ],
        },
      },
    };
    using instrScreen = mountView(instrWithSection);
    const secBtn = [...instrScreen.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("17"),
    )!;
    act(() => secBtn.click());
    expect(instrScreen.container.textContent).toContain("Strict rules text");
    await instrScreen.press("Native dismiss T3 instructions");
    expect(instrScreen.adapter.closeDetail).not.toHaveBeenCalled();
    expect(
      instrScreen.container.querySelector('[data-sheet="true"]')?.getAttribute("data-is-open"),
    ).toBe("true");
    expect(instrScreen.container.textContent).not.toContain("Strict rules text");
  });
});

describe("useSkillsManager three-state adapter wiring and deep-link routing", () => {
  it("drives setVisible, setSuspended, revalidate, hasCloudPublicConfig, and one-time deep-link seeding with exact call counts", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.hasCloudPublicConfig = true;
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
    }) {
      const { snapshot, visibility } = useSkillsManager({
        context: props.context,
        visible: props.visible,
        localPackageFilter: props.localPackageFilter,
      });
      const [draftText, setDraftText] = useState("");
      return (
        <div data-visibility={visibility}>
          <span>{snapshot.tab}</span>
          <input
            aria-label="Retained draft"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
          />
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
                  />
                </NativeWorkspaceInspectorContext>
              </NativePrimaryColumnContext>
            </NativeWorkspaceTabActivityContext>
          </RegistryContext.Provider>,
        );
      });
    };

    // 1. Starts off-screen (blurred): setSuspended(true), zero setVisible calls; hasCloudPublicConfig forwarded.
    renderState({ focused: false });
    expect(mocks.createSkillsManager).toHaveBeenCalledWith(
      expect.objectContaining({ hasCloudPublicConfig: true }),
    );
    expect(stub.adapter.setSuspended.mock.calls).toEqual([[true]]);
    expect(stub.adapter.setVisible.mock.calls).toEqual([]);

    // 2. Becomes visible: calls setVisible(true) and setSuspended(false); seeds route filter once.
    const pkgFilter = LibraryPackageId.make("review-kit");
    renderState({ focused: true, localPackageFilter: pkgFilter });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[true]]);
    expect(stub.adapter.setSuspended.mock.calls).toEqual([[true], [false]]);
    expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledTimes(1);
    expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledWith(pkgFilter);

    // 3. Occlusion (blur / tab switch / headerOnly / background / split collapse) calls setSuspended(true) ONCE and never calls setVisible(false)
    const draftInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Retained draft"]',
    )!;
    typeValue(draftInput, "survives-suspend");
    renderState({ focused: false, localPackageFilter: pkgFilter });
    renderState({ focused: true, tabActive: false, localPackageFilter: pkgFilter });
    renderState({ focused: true, headerOnly: true, localPackageFilter: pkgFilter });
    renderState({ focused: true, appActive: false, localPackageFilter: pkgFilter });
    renderState({
      focused: true,
      paneRole: "sidebar",
      primaryPresented: false,
      localPackageFilter: pkgFilter,
    });
    expect(stub.adapter.setSuspended.mock.calls).toEqual([[true], [false], [true]]);
    expect(stub.adapter.setVisible.mock.calls).toEqual([[true]]);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Retained draft"]')).toBe(
      draftInput,
    );
    expect(draftInput.value).toBe("survives-suspend");

    // 4. Return to visible: calls setVisible(true), setSuspended(false), revalidate() — does NOT re-seed route filter!
    renderState({ focused: true, appActive: true, localPackageFilter: pkgFilter });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[true], [true]]);
    expect(stub.adapter.setSuspended.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(stub.adapter.revalidate).toHaveBeenCalledTimes(1);
    expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledTimes(1);

    // 5. Explicit hidden (sheetOpen=false) calls setVisible(false)
    renderState({ visible: false, localPackageFilter: pkgFilter });
    expect(stub.adapter.setVisible.mock.calls).toEqual([[true], [true], [false]]);

    // 6. Unmount disposes cleanly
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

  it("normalizes legacy SettingsLibrary deep links into SettingsSkills", () => {
    expect(resolveLibraryDeepLinkParams(undefined)).toEqual({
      environmentId: undefined,
      draftProjectId: undefined,
      localPackageFilter: undefined,
      teamScope: undefined,
      requestedTab: "library",
      packageTools: true,
    });
    expect(resolveLibraryDeepLinkParams({ tab: "skills", packageId: "review-kit" })).toMatchObject({
      requestedTab: "library",
      packageTools: false,
      localPackageFilter: "review-kit",
    });
    expect(resolveLibraryDeepLinkParams({ tab: "connect", scope: "private" })).toMatchObject({
      requestedTab: "connect",
      packageTools: true,
      teamScope: "private",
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

    const restored = restoreSettingsLinkState(
      { routes: [{ name: "SettingsLibrary", params: { tab: "connect" } }] },
      undefined,
      true,
    );
    expect(restored?.routes.at(-1)).toMatchObject({
      name: "SettingsSkills",
      params: { requestedTab: "connect", packageTools: true },
    });

    const action = settingsLinkAction(
      { routes: [{ name: "SettingsLibrary", params: { packageId: "pkg-a" } }] },
      {
        key: "root-stack",
        index: 0,
        routeNames: ["Home", "Settings", "SettingsSkills"],
        routes: [{ key: "home-1", name: "Home" }],
        stale: false as const,
        type: "stack",
      },
    );
    expect(action?.payload.routes.at(-1)).toMatchObject({
      name: "SettingsSkills",
      params: { localPackageFilter: "pkg-a", requestedTab: "library", packageTools: true },
    });
  });
});
