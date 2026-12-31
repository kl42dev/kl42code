import { RegistryContext } from "@effect/atom-react";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import {
  createSkillsShellAdapter,
  type SkillsFailure,
  type SkillsManagerAdapter,
  type SkillsManagerParityAdapter,
  type SkillsManagerSnapshot,
  type SkillsOperationConfirmToken,
  type SkillsUnavailable,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  skillsManagerFixture,
  skillsManagerFixtureResults,
  skillsManagerParityFixture,
  skillsOperationFixture,
  skillsOperationHistoryFixture,
} from "@t3tools/client-runtime/state/skillsManager.fixture";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SkillInventoryPage,
  ThreadId,
} from "@t3tools/contracts";
import { LibraryPackageId } from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { act, startTransition, useLayoutEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import inventoryFixture from "../../../../../packages/contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };

import type { AppBarMenu } from "../../components/ui/AppBar.types";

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
      navigate: vi.fn(),
      reachHistoryEnd: null as (() => void) | null,
      announceForAccessibility: vi.fn(),
      settingsMenu: null as AppBarMenu | null,
      renderedSettingsMenus: [] as readonly AppBarMenu[],
      settingsFilter: {
        availableTargets: [] as ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
        selectedTargets: [] as ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
        selectedIds: null as ReadonlySet<EnvironmentId> | null,
        selectAll: (() => undefined) as () => void,
        selectedProjectKey: null as string | null,
        selectedProjectMembers: [] as ReadonlyArray<{
          readonly id: ProjectId;
          readonly environmentId: EnvironmentId;
        }>,
      },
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
      lastLegendListKeyExtractor: null as ((item: unknown, index: number) => string) | null,
      lastLegendListScrollComponent: null as unknown,
    },
  };
});

vi.mock("expo-crypto", () => ({ getRandomBytes: (length: number) => new Uint8Array(length) }));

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
  AccessibilityInfo: {
    announceForAccessibility: (...args: unknown[]) => mocks.announceForAccessibility(...args),
  },
  Alert: { alert: mocks.alert },
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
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
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children, horizontal }: { children?: ReactNode; horizontal?: boolean }) => {
    if (horizontal) mocks.horizontalScrollUsed = true;
    return <div data-scroll="vertical">{children}</div>;
  },
  View: ({
    children,
    accessibilityRole,
    accessibilityLiveRegion,
    className,
    style,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
    accessibilityLiveRegion?: "none" | "polite" | "assertive";
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div
      role={accessibilityRole}
      aria-live={accessibilityLiveRegion === "none" ? "off" : accessibilityLiveRegion}
      data-class={className}
      style={style as React.CSSProperties | undefined}
    >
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
    accessibilityState?: { selected?: boolean; checked?: boolean; disabled?: boolean };
  }) => (
    <button
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
      aria-selected={accessibilityState?.selected}
      aria-checked={accessibilityState?.checked}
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
    readonly ListFooterComponent?: ReactNode;
    readonly onEndReached?: (() => void) | undefined;
    readonly horizontal?: boolean;
  }) => {
    if (props.onEndReached) {
      mocks.reachHistoryEnd = props.onEndReached;
    } else {
      mocks.lastLegendListData = props.data;
      mocks.lastLegendListKeyExtractor = props.keyExtractor as (
        item: unknown,
        index: number,
      ) => string;
      mocks.lastLegendListScrollComponent = props.renderScrollComponent ?? null;
    }
    const windowed = props.data.slice(0, mocks.legendListWindowSize);
    const body = (
      <div
        data-history-list={props.onEndReached ? "true" : undefined}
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
        {props.ListFooterComponent}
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
  useNavigation: () => ({ dispatch: vi.fn(), goBack: vi.fn(), navigate: mocks.navigate }),
}));
vi.mock("../settings/components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => mocks.settingsMenu,
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    menus,
  }: {
    readonly children?: ReactNode;
    readonly menus?: readonly AppBarMenu[];
  }) => {
    mocks.renderedSettingsMenus = menus ?? [];
    return <div data-settings-screen>{children}</div>;
  },
}));
vi.mock("../settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => mocks.settingsFilter,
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
    ref,
    accessibilityLabel,
    accessibilityHint,
    value,
    onChangeText,
    onFocus,
    editable = true,
  }: {
    ref?: React.Ref<HTMLInputElement>;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    value?: string;
    onChangeText?: (text: string) => void;
    onFocus?: () => void;
    editable?: boolean;
  }) => (
    <input
      ref={ref}
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
      value={value ?? ""}
      disabled={!editable}
      onFocus={onFocus}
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
vi.mock("../../components/ui/useBarInset", () => ({
  useBarOverlap: () => (process.env.T3_MOBILE_TEST_PLATFORM === "android" ? 0 : 56),
}));
vi.mock("../../components/ui/Pane", () => ({
  usePaneRole: () => mocks.paneRole,
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title, onClose }: { title: string; onClose: () => void }) => (
    <div>
      <span>{title}</span>
      <button onClick={onClose}>Close root sheet</button>
    </div>
  ),
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: ({ children }: { children?: ReactNode }) => (
    <div data-native-scroll="true">{children}</div>
  ),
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
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => false,
  readEnvironmentScope: () => false,
}));
vi.mock("../../state/remoteComposerStop", () => ({
  useMobileComposerStopBinding: () => ({ snapshot: { handlesPress: false } }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../threads/ThreadComposerStopFeedback", () => ({
  ThreadComposerStopFeedback: () => null,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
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
  LibraryCheckoutPin: (p: { readonly connected?: boolean; readonly enabled?: boolean }) => (
    <div
      data-package-tool="checkout-pin"
      data-connected={String(Boolean(p.connected))}
      data-enabled={String(p.enabled !== false)}
    />
  ),
}));
vi.mock("../settings/components/LibraryMcpAuthor", () => ({
  LibraryMcpAuthor: (p: { readonly connected?: boolean; readonly enabled?: boolean }) => (
    <div
      data-package-tool="mcp-author"
      data-connected={String(Boolean(p.connected))}
      data-enabled={String(p.enabled !== false)}
    />
  ),
}));
vi.mock("../settings/components/ProjectLibrary", () => ({
  ProjectLibrary: (p: { readonly connected?: boolean; readonly enabled?: boolean }) => (
    <div
      data-package-tool="project-library"
      data-connected={String(Boolean(p.connected))}
      data-enabled={String(p.enabled !== false)}
    />
  ),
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

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import {
  NativePrimaryColumnContext,
  NativeWorkspaceInspectorContext,
  NativeWorkspaceTabActivityContext,
} from "../../native/v5-workspace-context";
import { restoreSettingsLinkState, settingsLinkAction } from "../settings/settings-navigation";
import { SkillsRouteScreen } from "../threads/ThreadActivePromptsSheet";
import { SettingsSkillsRouteScreen } from "./SkillsScreens";
import { SkillsManagerView } from "./SkillsManagerView";
import { useSkillsDirtyTargetLatch } from "./skillsDetailTypes";
import { formatSkillsError, unavailableReasonLabel, type GtFn } from "./skillsReasonLabels";
import {
  computeSkillsVisibility,
  resolveLibraryDeepLinkParams,
  useSkillsManager,
} from "./useSkillsManager";

function withOperationDefaults(snapshot: SkillsManagerSnapshot): SkillsManagerSnapshot {
  const { detail, controls } = snapshot;
  return {
    ...snapshot,
    operation: snapshot.operation ?? null,
    operationHistory: snapshot.operationHistory ?? null,
    scopeOperations: snapshot.scopeOperations ?? [],
    unlistedPlacements: snapshot.unlistedPlacements ?? [],
    controls: {
      ...controls,
      openOperationHistory: controls.openOperationHistory ?? {
        enabled: false,
        reason: "unsupported",
      },
    },
    detail:
      detail?.kind === "local" || detail?.kind === "inventory"
        ? { ...detail, operations: detail.operations ?? [] }
        : detail,
  };
}

function makeStubAdapter(initial: SkillsManagerSnapshot) {
  let current = withOperationDefaults(initial);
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
    addPin: vi.fn<SkillsManagerAdapter["addPin"]>(() => ok),
    removePin: vi.fn(() => ok),
    togglePin: vi.fn(() => ok),
    turnOffPins: vi.fn(() => ok),
    resetPins: vi.fn(() => ok),
    clearPins: vi.fn(() => ok),
    createSkill: vi.fn<SkillsManagerAdapter["createSkill"]>(() =>
      Promise.resolve({
        ok: true as const,
        value: {
          name: "new-skill",
          discovered: true,
          pinned: false,
          createdCopy: { kind: "not-discovered-yet" as const },
        },
      }),
    ),
    openCreatedSkill: vi.fn<SkillsManagerAdapter["openCreatedSkill"]>(() => ok),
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
    openOperation: vi.fn<SkillsManagerParityAdapter["openOperation"]>(() => ok),
    setOperationChoice: vi.fn<SkillsManagerParityAdapter["setOperationChoice"]>(() => ok),
    switchOperationToCopy: vi.fn<SkillsManagerParityAdapter["switchOperationToCopy"]>(() => ok),
    confirmOperation: vi.fn<SkillsManagerParityAdapter["confirmOperation"]>(() => ok),
    retryOperation: vi.fn<SkillsManagerParityAdapter["retryOperation"]>(() => ok),
    previewOperationAgain: vi.fn<SkillsManagerParityAdapter["previewOperationAgain"]>(() => ok),
    refreshOperation: vi.fn<SkillsManagerParityAdapter["refreshOperation"]>(() => ok),
    previewOperationUndo: vi.fn<SkillsManagerParityAdapter["previewOperationUndo"]>(() => ok),
    closeOperation: vi.fn(),
    openOperationHistory: vi.fn<SkillsManagerParityAdapter["openOperationHistory"]>(() => ok),
    loadMoreOperationHistory: vi.fn<SkillsManagerParityAdapter["loadMoreOperationHistory"]>(
      () => ok,
    ),
    closeOperationHistory: vi.fn(),
    reopenLocalTools: vi.fn(() => ({ ok: true as const, value: undefined })),
    openInventoryFile: vi.fn<SkillsManagerParityAdapter["openInventoryFile"]>(() => ({
      ok: false,
      error: "not-applicable",
    })),
  } satisfies SkillsManagerParityAdapter;
  return {
    adapter,
    publish(next: SkillsManagerSnapshot) {
      current = withOperationDefaults(next);
      for (const listener of listeners) listener();
    },
  };
}

function mountView(
  snapshot: SkillsManagerSnapshot,
  onOpenLabs?: () => void,
  customAdapter?: SkillsManagerParityAdapter,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.focused = true;
  mocks.appActive = true;
  mocks.paneRole = null;
  mocks.backListeners.clear();
  mocks.alert.mockReset();
  mocks.settingsMenu = null;
  mocks.renderedSettingsMenus = [];
  mocks.horizontalScrollUsed = false;
  mocks.screenScrollViewUsed = false;
  mocks.reachHistoryEnd = null;
  mocks.lastLegendListData = null;
  mocks.lastLegendListKeyExtractor = null;
  mocks.lastLegendListScrollComponent = null;
  const stub = makeStubAdapter(snapshot);
  const activeAdapter = customAdapter ?? stub.adapter;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(<SkillsManagerView adapter={activeAdapter} onOpenLabs={onOpenLabs} />);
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
  "space-not-found": true,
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

describe("SkillsManagerView all-125 fixture and typed-reason coverage", () => {
  it("covers all 125 model snapshots and every closed reason/failure union member has a localized string", () => {
    expect(ALL_FIXTURE_KEYS).toHaveLength(125);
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

describe("SkillsManagerView list integration at 1,000 rows", () => {
  it("passes model rows unchanged to LegendList with row.id keyExtractor and ScreenScrollView", () => {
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
    expect(mocks.lastLegendListData).toBe(rows);
    expect(mocks.lastLegendListData).toHaveLength(1000);
    expect(mocks.lastLegendListKeyExtractor?.(rows[0], 0)).toBe("row-0");
    expect(mocks.lastLegendListKeyExtractor?.(rows[500], 500)).toBe("row-500");
    expect(mocks.lastLegendListKeyExtractor?.(rows[999], 999)).toBe("row-999");
    expect(mocks.lastLegendListScrollComponent).toBe(ScreenScrollView);
    expect(mocks.screenScrollViewUsed).toBe(true);
    expect(mocks.horizontalScrollUsed).toBe(false);
    // Unrelated snapshot update preserves exact model rows identity (native mounted-row bound is verified on device in Pass 7).
    act(() => screen.publish({ ...thousandSnap, suspended: true }));
    expect(mocks.lastLegendListData).toBe(rows);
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

    // 6. Post-conflict reload disables Save until Keep my draft, then Save passes captured target.id and preserves draft on target-changed
    const invDetail = skillsManagerFixture.inventory.detail;
    if (invDetail?.kind !== "inventory" || !invDetail.binding) {
      throw new Error("Missing inventory detail fixture");
    }
    const invBinding = invDetail.binding;
    act(() =>
      screen.publish({
        ...skillsManagerFixture.inventory,
        detail: {
          ...invDetail,
          content: "# Review (updated on disk)\n",
          binding: { ...invBinding, revision: "revision-reloaded" },
        },
      }),
    );
    expect(screen.button("Save")?.disabled).toBe(true);
    await screen.press("Keep my draft");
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
    expect(
      [...acctTools.container.querySelectorAll('[data-sheet="true"] span')].map((node) =>
        node.textContent?.trim(),
      ),
    ).toContain("Connect account");

    using regTools = mountView(skillsManagerFixture.registeredCheckoutTools);
    await regTools.press("Close Registered checkout");
    expect(regTools.adapter.closeDetail).toHaveBeenCalledTimes(1);
    expect(regTools.adapter.closePackageTools).not.toHaveBeenCalled();
    expect(
      regTools.container.querySelector('[data-sheet="true"]')?.getAttribute("data-is-open"),
    ).toBe("true");

    // Connect package tools passes toolsTarget.scope as initialScope and reads detail.tools for enabled
    using pkgTools = mountView(skillsManagerFixture.package);
    const registryEl = pkgTools.container.querySelector('[data-package-tool="connect-registry"]');
    expect(registryEl?.getAttribute("data-initial-scope")).toBe("private");
    expect(registryEl?.getAttribute("data-enabled")).toBe("true");
    act(() => pkgTools.publish(skillsManagerFixture.suspendedRowTools));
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
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(editScreen.container.textContent).toContain("Discard unsaved changes?");
    expect(editScreen.adapter.closeDetail).not.toHaveBeenCalled();

    // Choosing Discard clears the draft cleanly so reopening the exact same copy has no stale dirty flag
    await editScreen.press("Discard");
    expect(editScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);
    act(() => editScreen.publish({ ...skillsManagerFixture.inventory, detail: null }));
    act(() => editScreen.publish(skillsManagerFixture.inventory));
    expect(
      editScreen.container
        .querySelector('[data-sheet="true"]')
        ?.getAttribute("data-prevent-native-dismiss"),
    ).toBe("false");
    await editScreen.press("Native dismiss Review");
    expect(editScreen.adapter.closeDetail).toHaveBeenCalledTimes(2);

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
    const stub = makeStubAdapter(skillsManagerFixture.exactPackageFilterOffered);
    stub.adapter.setLocalPackageFilter.mockImplementation((id) => {
      const current = stub.adapter.getSnapshot();
      if (current.localPackageFilterEdit) {
        stub.publish({
          ...current,
          localPackageFilter: id,
          localPackageFilterEdit: {
            ...current.localPackageFilterEdit,
            applied: id,
            clear: id === null ? null : current.localPackageFilterEdit.apply,
          },
        });
      }
    });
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

const rcEnvA = EnvironmentId.make("rc-environment-a");
const rcEnvB = EnvironmentId.make("rc-environment-b");
const rcProject = ProjectId.make("rc-project");
const rcInstance = ProviderInstanceId.make("codex");
const rcTeam = "team:00000000-0000-4000-8000-000000000001" as const;

function rcContext(
  environmentId = rcEnvA,
  requestedTab: SkillsLaunchContext["requestedTab"] = "project",
): SkillsLaunchContext {
  return {
    environmentId,
    requestedTab,
    requestedDriver: ProviderDriverKind.make("codex"),
    savedThreadId: null,
    draftProjectId: rcProject,
    isScratch: false,
  };
}

const decodeInventoryPage = Schema.decodeUnknownSync(SkillInventoryPage);

function makeRealAdapter(
  context = rcContext(),
  onCommand?: (
    name: string,
    request: { environmentId: EnvironmentId; input: unknown },
  ) => Effect.Effect<unknown, { readonly reason: string }> | undefined,
  placement?: Pick<Parameters<typeof createSkillsShellAdapter>[0], "randomBytes">,
) {
  type Inputs = Parameters<typeof createSkillsShellAdapter>[0];
  type Command = keyof Inputs["commands"];
  type Environment = ReturnType<Inputs["environment"]> extends Atom.Atom<infer A> ? A : never;
  type Store = ReturnType<Inputs["connect"]>;
  type Request = { environmentId: EnvironmentId; input: unknown };
  const registry = AtomRegistry.make();
  const calls: { name: Command; request: Request }[] = [];
  const page = { ...decodeInventoryPage(inventoryFixture.page), nextCursor: null };
  const offlineAtom = Atom.make(new Set<EnvironmentId>() as ReadonlySet<EnvironmentId>).pipe(
    Atom.keepAlive,
  );
  const environments = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const offline = get(offlineAtom).has(environmentId);
      const config = offline
        ? null
        : ({
            environment: {
              environmentId,
              label: environmentId === rcEnvA ? "Machine A" : "Machine B",
              capabilities: {
                activePrompts: true,
                activePromptsManage: true,
                activePromptsCatalog: true,
                skillInventory: true,
              },
            },
            libraryManagement: 1,
            ...(placement ? { skillPlacementOps: 1 } : {}),
            providers: [
              {
                instanceId: rcInstance,
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                status: "ready",
              },
            ],
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              activePromptsEnabled: true,
              defaultActivePromptSkills: ["review"],
              projectSettingsOverrides: {
                [rcProject]: { activePromptSkillsByDriver: { codex: ["codex-only"] } },
              },
            },
          } as unknown as NonNullable<Environment["config"]>);
      return {
        config,
        authorization: offline
          ? null
          : {
              config,
              socket: {},
              route: {},
              session: {
                authenticated: true,
                permissions: [
                  "filesystem:read",
                  "filesystem:write",
                  "settings:write",
                  "orchestration:read",
                ],
              },
            },
      } as unknown as Environment;
    }),
  );
  const held = Atom.make({
    projects: [
      {
        environmentId: rcEnvA,
        projectId: rcProject,
        title: "Project A",
        workspaceRoot: "/checkout-a",
      },
      {
        environmentId: rcEnvB,
        projectId: rcProject,
        title: "Project B",
        workspaceRoot: "/checkout-b",
      },
    ],
  }).pipe(Atom.keepAlive);
  const commands = new Proxy(
    {},
    {
      get: (_, name: Command) => ({
        label: name,
        permissionAtom: () => Atom.make(true),
        run: (_registry: unknown, request: Request) => {
          calls.push({ name, request });
          const custom = onCommand?.(String(name), request);
          if (custom !== undefined) return custom;
          return Effect.sync(() => {
            if (name === "listSkillInventory") return page;
            if (name === "readSkillInventoryFile") return inventoryFixture.found;
            if (name === "createActivePromptSkill") {
              return { name: "machine-bound", discovered: true };
            }
            return undefined;
          });
        },
      }),
    },
  ) as Inputs["commands"];
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ account: null, teamsStatus: "idle", evictionGeneration: 0, spaces: [] }),
    observeSkillSummaries: () => ({ setDemand: vi.fn(), dispose: vi.fn() }),
  } as unknown as Store;
  const adapter = createSkillsShellAdapter({
    registry,
    context,
    held: () => held,
    environment: environments,
    commands,
    hasCloudPublicConfig: false,
    connect: () => store,
    ...placement,
  });
  return {
    registry,
    adapter,
    calls,
    getProjects() {
      return registry.get(held).projects;
    },
    setProjects(
      projects: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
      }>,
    ) {
      registry.set(held, { ...registry.get(held), projects: [...projects] });
    },
    setOffline(envId: EnvironmentId, offline: boolean) {
      const next = new Set(registry.get(offlineAtom));
      if (offline) next.add(envId);
      else next.delete(envId);
      registry.set(offlineAtom, next);
    },
    [Symbol.dispose]() {
      adapter.dispose();
      registry.dispose();
    },
  };
}

function inputByLabel(screen: { container: HTMLElement }, label: string) {
  return screen.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
}

function whenSnapshot(
  adapter: SkillsManagerAdapter,
  matches: (snapshot: SkillsManagerSnapshot) => boolean,
) {
  const current = adapter.getSnapshot();
  if (matches(current)) return Promise.resolve(current);
  const deferred = Promise.withResolvers<SkillsManagerSnapshot>();
  const stop = adapter.subscribe(() => {
    const next = adapter.getSnapshot();
    if (!matches(next)) return;
    stop();
    deferred.resolve(next);
  });
  return deferred.promise;
}

async function openReadyInventory(adapter: SkillsManagerAdapter) {
  const row = adapter.getSnapshot().rows.find((entry) => entry.ref.kind === "inventory")!;
  await act(async () => {
    adapter.openDetail(row.ref);
    await whenSnapshot(
      adapter,
      (s) => s.detail?.kind === "inventory" && s.controls.saveFile.enabled,
    );
  });
  return row;
}

function mountSettingsRoute(
  real: ReturnType<typeof makeRealAdapter>,
  params?: Parameters<typeof SettingsSkillsRouteScreen>[0]["route"]["params"],
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.createSkillsManager.mockReset().mockReturnValue(real.adapter);
  const container = document.createElement("div");
  const root = createRoot(container);
  const rerender = () =>
    root.render(
      <RegistryContext.Provider value={real.registry}>
        <SettingsSkillsRouteScreen route={{ params }} />
      </RegistryContext.Provider>,
    );
  return {
    container,
    rerender,
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

describe("SkillsManagerView Round C & D regressions", () => {
  it("Round D P1-6 & Ruling 1: unaccepted Apply keeps typed filter, Clear clears both, and pin closes without Alert", async () => {
    using screen = mountView(skillsManagerFixture.exactPackageFilterApplied);
    expect(screen.button("Clear filter")).toBeDefined();
    typeValue(inputByLabel(screen, "Filter by package ID")!, "not-applied");
    await screen.press("Apply filter");
    expect(screen.adapter.setLocalPackageFilter).toHaveBeenCalledExactlyOnceWith("not-applied");
    expect(inputByLabel(screen, "Filter by package ID")?.value).toBe("not-applied");

    await screen.press("Clear filter");
    expect(screen.adapter.setLocalPackageFilter).toHaveBeenLastCalledWith(null);
    expect(inputByLabel(screen, "Filter by package ID")?.value).toBe("");

    // Pin input is an ordinary field (Ruling 1): Back closes immediately without Alert
    using pinScreen = mountView(skillsManagerFixture.unlockedDriverPins);
    typeValue(inputByLabel(pinScreen, "Add skill pin")!, "ordinary-pin");
    expect(pinScreen.triggerBack()).toBe(true);
    expect(pinScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("Round D Ruling 4: clean disconnect moves immediately to B while dirty disconnect stays latched on A with disabled Save", async () => {
    const availableBoth = [{ environmentId: rcEnvA }, { environmentId: rcEnvB }];
    const connectedEnvs = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
    ];
    let available = availableBoth;

    const syncFilter = () => {
      mocks.settingsFilter = {
        availableTargets: available,
        selectedTargets: available,
        selectedIds: null,
        selectAll: () => undefined,
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
    };

    // 1. Clean: A disconnects -> moves immediately to B as at Round B
    using cleanReal = makeRealAdapter();
    mocks.environments = connectedEnvs;
    const cleanSpy = vi.spyOn(cleanReal.adapter, "setContext");
    using cleanRoute = mountSettingsRoute(cleanReal);
    syncFilter();
    await act(async () => cleanRoute.rerender());
    available = [{ environmentId: rcEnvB }];
    syncFilter();
    await act(async () => cleanRoute.rerender());
    expect(cleanSpy).toHaveBeenCalledWith(expect.objectContaining({ environmentId: rcEnvB }));

    // 2. Dirty: A disconnects -> stays latched on A with draft text & disabled Save until sheet closes
    using dirtyReal = makeRealAdapter();
    mocks.alert.mockReset();
    available = availableBoth;
    mocks.environments = connectedEnvs;
    const dirtySpy = vi.spyOn(dirtyReal.adapter, "setContext");
    using dirtyRoute = mountSettingsRoute(dirtyReal);
    try {
      syncFilter();
      await act(async () => dirtyRoute.rerender());
      await openReadyInventory(dirtyReal.adapter);
      const btn = (label: string) =>
        [...dirtyRoute.container.querySelectorAll("button")].find(
          (b) => b.getAttribute("aria-label") === label,
        );
      await act(async () => btn("Edit")!.click());
      typeValue(inputByLabel(dirtyRoute, "Skill file content")!, "unsaved draft on A");

      dirtySpy.mockClear();
      available = [{ environmentId: rcEnvB }];
      mocks.environments = [
        { environmentId: rcEnvA, label: "Machine A", connection: { phase: "disconnected" } },
        { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
      ];
      act(() => dirtyReal.setOffline(rcEnvA, true));
      syncFilter();
      await act(async () => dirtyRoute.rerender());
      expect(dirtySpy).not.toHaveBeenCalled();
      expect(inputByLabel(dirtyRoute, "Skill file content")?.value).toBe("unsaved draft on A");
      expect(btn("Save")?.disabled).toBe(true);

      // Closing the sheet releases the latch and moves to B
      await act(async () => btn("Close Review")!.click());
      expect(mocks.alert).not.toHaveBeenCalled();
      expect(dirtyRoute.container.textContent).toContain("Discard unsaved changes?");
      await act(async () => btn("Discard")!.click());
      await act(async () => dirtyRoute.rerender());
      expect(dirtySpy).toHaveBeenCalledWith(expect.objectContaining({ environmentId: rcEnvB }));
    } finally {
      mocks.environments = [];
    }
  });

  it("Round D P1-5: every reload (R1 -> R2 -> Keep -> R3, plus same-text new revision) shows disk text beside draft and blocks Save until chosen", async () => {
    let disk = {
      ...inventoryFixture.found,
      content: "revision one",
      s0EditContext: { ...inventoryFixture.found.s0EditContext, revision: "rd-r1" },
    };
    using real = makeRealAdapter(rcContext(), (name, request) => {
      if (name === "readSkillInventoryFile") return Effect.sync(() => disk);
      if (name === "writeActivePromptSkill") {
        const { expectedRevision } = request.input as { expectedRevision: string };
        return expectedRevision === disk.s0EditContext.revision
          ? Effect.succeed({ filePath: "/checkout-a/SKILL.md", revision: "rd-saved" })
          : Effect.fail({ reason: "conflict" });
      }
      return undefined;
    });
    using screen = mountView(real.adapter.getSnapshot(), undefined, real.adapter);
    await act(async () => real.adapter.setVisible(true));
    await openReadyInventory(real.adapter);
    await screen.press("Edit");
    typeValue(inputByLabel(screen, "Skill file content")!, "retained-draft");

    // R1 -> conflict against R2 -> Reload copy -> Keep my draft -> Save unlocked
    disk = {
      ...disk,
      content: "review this second revision",
      s0EditContext: { ...disk.s0EditContext, revision: "rd-r2" },
    };
    await screen.press("Save");
    await whenSnapshot(real.adapter, (s) => s.controls.rereadFile.enabled);
    await screen.press("Reload copy");
    expect(screen.container.textContent).toContain("review this second revision");
    expect(screen.button("Use reloaded copy (replaces draft)")).toBeDefined();
    expect(screen.button("Save")?.disabled).toBe(true);
    await screen.press("Keep my draft");
    expect(screen.button("Save")?.disabled).toBe(false);

    // Suspend -> external R3 -> Resume (stale) -> Reload copy -> R3 MUST show and disable Save again
    await act(async () => real.adapter.setSuspended(true));
    disk = {
      ...disk,
      content: "unseen third revision",
      s0EditContext: { ...disk.s0EditContext, revision: "rd-r3" },
    };
    await act(async () => {
      real.adapter.setSuspended(false);
      await whenSnapshot(
        real.adapter,
        (s) => s.detailStatus === "stale" && s.controls.rereadFile.enabled,
      );
    });
    await screen.press("Reload copy");
    expect(screen.container.textContent).toContain("unseen third revision");
    expect(screen.button("Save")?.disabled).toBe(true);
    await screen.press("Keep my draft");
    expect(screen.button("Save")?.disabled).toBe(false);
    await screen.press("Save");
    expect(
      real.calls.filter(({ name }) => name === "writeActivePromptSkill").at(-1)?.request.input,
    ).toMatchObject({ expectedRevision: "rd-r3", content: "retained-draft" });

    // Same-text changed revision also requires review, and Use reloaded copy (replaces draft) adopts it
    await openReadyInventory(real.adapter);
    await screen.press("Edit");
    typeValue(inputByLabel(screen, "Skill file content")!, "local-to-replace");
    disk = { ...disk, s0EditContext: { ...disk.s0EditContext, revision: "rd-r4-same-bytes" } };
    await screen.press("Save");
    await whenSnapshot(real.adapter, (s) => s.controls.rereadFile.enabled);
    await screen.press("Reload copy");
    expect(screen.container.textContent).toContain("Reloaded file from disk");
    expect(screen.button("Save")?.disabled).toBe(true);
    await screen.press("Use reloaded copy (replaces draft)");
    expect(inputByLabel(screen, "Skill file content")?.value).toBe("unseen third revision");
    expect(screen.container.textContent).not.toContain("Reloaded file from disk");
  });

  it("Round D P2-3 & P1-7: Create keeps unavailable captured provider without substituting and treats choice-only changes as dirty", async () => {
    const fixture = skillsManagerFixture.creationOptions;
    const first = fixture.creatableInstances[0]!;
    const replacement = {
      ...first,
      instanceId: ProviderInstanceId.make("replacement"),
      label: "Replacement",
    };
    using screen = mountView({ ...fixture, creatableInstances: [first, replacement] });
    await screen.press("New skill");
    typeValue(inputByLabel(screen, "Skill name")!, "bound-provider");
    act(() => screen.publish({ ...fixture, creatableInstances: [replacement] }));
    expect(screen.button(first.label)?.getAttribute("aria-checked")).toBe("true");
    expect(screen.button(first.label)?.disabled).toBe(true);
    expect(screen.button("Create skill")?.disabled).toBe(true);
    expect(screen.adapter.createSkill).not.toHaveBeenCalled();

    // Choosing the replacement provider explicitly re-enables Create for that provider
    await screen.press("Replacement");
    expect(screen.button("Create skill")?.disabled).toBe(false);
    await screen.press("Create skill");
    expect(screen.adapter.createSkill).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: replacement.instanceId, name: "bound-provider" }),
      false,
      fixture.target.id,
    );

    // Choice-only change (Pin after creating without typing) asks before discarding on Cancel
    using pinOnly = mountView(fixture);
    await pinOnly.press("New skill");
    await pinOnly.press("Pin after creating");
    expect(pinOnly.button("Pin after creating")?.getAttribute("aria-checked")).toBe("true");
    await pinOnly.press("Cancel");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(pinOnly.container.textContent).toContain("Discard new skill?");
  });

  it("Round D P1-3: Save/Create/Add release pending state in finally and sheets can close while a write is in flight", async () => {
    // Dirty file save in flight -> Back asks once, Discard closes sheet cleanly
    const pendingSave =
      Promise.withResolvers<Awaited<ReturnType<SkillsManagerAdapter["saveFile"]>>>();
    using saveScreen = mountView(skillsManagerFixture.inventory);
    saveScreen.adapter.saveFile.mockReturnValueOnce(pendingSave.promise);
    await saveScreen.press("Edit");
    typeValue(inputByLabel(saveScreen, "Skill file content")!, "in-flight-edit");
    await saveScreen.press("Save");
    expect(saveScreen.triggerBack()).toBe(true);
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(saveScreen.container.textContent).toContain("Discard unsaved changes?");
    await saveScreen.press("Discard");
    expect(saveScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);
    await act(async () => pendingSave.resolve({ ok: true, value: undefined }));

    // Rejected Save releases local submitting state in finally and surfaces an error
    using rejectScreen = mountView(skillsManagerFixture.inventory);
    rejectScreen.adapter.saveFile.mockRejectedValueOnce(new Error("boom"));
    await rejectScreen.press("Edit");
    typeValue(inputByLabel(rejectScreen, "Skill file content")!, "reject-edit");
    await rejectScreen.press("Save");
    expect(rejectScreen.button("Save")?.disabled).toBe(false);
    expect(rejectScreen.container.textContent).toContain("The operation failed. Try again.");

    // Dirty Create in flight -> Cancel asks once, Discard closes sheet
    mocks.alert.mockClear();
    const pendingCreate =
      Promise.withResolvers<Awaited<ReturnType<SkillsManagerAdapter["createSkill"]>>>();
    using createScreen = mountView(skillsManagerFixture.creationOptions);
    createScreen.adapter.createSkill.mockReturnValueOnce(pendingCreate.promise);
    await createScreen.press("New skill");
    typeValue(inputByLabel(createScreen, "Skill name")!, "in-flight-create");
    await createScreen.press("Create skill");
    await createScreen.press("Cancel");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(createScreen.container.textContent).toContain("Discard new skill?");
    await createScreen.press("Discard");
    expect(inputByLabel(createScreen, "Skill name")).toBeNull();
    await act(async () =>
      pendingCreate.resolve({
        ok: true,
        value: {
          name: "in-flight-create",
          discovered: true,
          pinned: false,
          createdCopy: { kind: "not-discovered-yet" },
        },
      }),
    );

    // Clean pin Add in flight -> Back closes immediately with zero Alerts
    mocks.alert.mockClear();
    const pendingPin = Promise.withResolvers<Awaited<ReturnType<SkillsManagerAdapter["addPin"]>>>();
    using pinScreen = mountView(skillsManagerFixture.unlockedDriverPins);
    pinScreen.adapter.addPin.mockReturnValueOnce(pendingPin.promise);
    typeValue(inputByLabel(pinScreen, "Add skill pin")!, "in-flight-pin");
    await pinScreen.press("Pin");
    expect(pinScreen.triggerBack()).toBe(true);
    expect(pinScreen.adapter.closeDetail).toHaveBeenCalledTimes(1);
    expect(mocks.alert).not.toHaveBeenCalled();
    await act(async () => pendingPin.resolve({ ok: true, value: undefined }));
  });

  it("Round C P2-2: target change on background transition withdraws demand before setContext and starts zero requests on B", async () => {
    using real = makeRealAdapter();
    mocks.createSkillsManager.mockReset().mockReturnValue(real.adapter);
    mocks.appActive = mocks.focused = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    function Host({ environmentId }: { readonly environmentId: EnvironmentId }) {
      useSkillsManager({ context: rcContext(environmentId) });
      return null;
    }
    const renderEnv = async (environmentId: EnvironmentId) => {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={real.registry}>
            <Host environmentId={environmentId} />
          </RegistryContext.Provider>,
        ),
      );
    };
    try {
      await renderEnv(rcEnvA);
      expect(real.calls.some(({ request }) => request.environmentId === rcEnvA)).toBe(true);
      mocks.appActive = false;
      await renderEnv(rcEnvB);
      expect(real.adapter.getSnapshot().suspended).toBe(true);
      expect(real.calls.filter(({ request }) => request.environmentId === rcEnvB)).toEqual([]);
    } finally {
      act(() => root.unmount());
      mocks.appActive = true;
    }
  });

  it("Round C P2-4: Create keeps captured path on drift, freezes implicit folder & pin while suspended, and submits pin intent unchanged", async () => {
    // 1) Path stays on captured machine A during retarget to B
    using real = makeRealAdapter();
    using screen = mountView(real.adapter.getSnapshot(), undefined, real.adapter);
    await act(async () => real.adapter.setVisible(true));
    await screen.press("New skill");
    typeValue(inputByLabel(screen, "Skill name")!, "machine-bound");
    const sheet = screen.container.querySelector('[data-sheet="true"][aria-label="New skill"]')!;
    expect(sheet.textContent).toMatch(/\/checkout-a\/.*\/machine-bound\/SKILL\.md/);
    await act(async () => real.adapter.setContext(rcContext(rcEnvB)));
    expect(sheet.textContent).toContain("Machine A · Project A");
    expect(sheet.textContent).not.toMatch(/\/checkout-b\/.*\/machine-bound\/SKILL\.md/);

    // 2) Implicit Project folder & checked Pin survive suspension without flipping
    using real2 = makeRealAdapter();
    using screen2 = mountView(real2.adapter.getSnapshot(), undefined, real2.adapter);
    await act(async () => real2.adapter.setVisible(true));
    await screen2.press("New skill");
    typeValue(inputByLabel(screen2, "Skill name")!, "freeze-skill");
    expect(screen2.button("Project folder")?.getAttribute("aria-selected")).toBe("true");
    await screen2.press("Pin after creating");
    expect(screen2.button("Pin after creating")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => real2.adapter.setSuspended(true));
    expect(screen2.button("Project folder")?.getAttribute("aria-selected")).toBe("true");
    expect(screen2.button("Pin after creating")?.getAttribute("aria-checked")).toBe("true");

    // 3) Disabled pin capability preserves user pin intent on submit
    const fixture = skillsManagerFixture.creationOptions;
    using screen3 = mountView(fixture);
    await screen3.press("New skill");
    typeValue(inputByLabel(screen3, "Skill name")!, "requested-pin");
    await screen3.press("Pin after creating");
    act(() =>
      screen3.publish({
        ...fixture,
        creatableInstances: fixture.creatableInstances.map((instance) => ({
          ...instance,
          pinAfterCreate: { enabled: false, reason: "policy-locked" },
        })),
      }),
    );
    await screen3.press("Create skill");
    expect(screen3.adapter.createSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: "requested-pin" }),
      true,
      fixture.target.id,
    );
  });

  it("Round C P2-8: Inventory source shows per-provider instance statuses and truncated notice", () => {
    const fixture = skillsManagerFixture.savedWorktree;
    using screen = mountView({
      ...fixture,
      sourceProgress: {
        ...fixture.sourceProgress,
        inventory: {
          mode: "skills",
          reason: "partial-pending",
          inventory: {
            checkout: "worktree",
            coverage: "partial-pending",
            instancesTruncated: true,
            instances: [
              {
                instanceId: ProviderInstanceId.make("rc-unsupported-harness"),
                driver: ProviderDriverKind.make("codex"),
                status: "unavailable",
              },
            ],
          },
        },
      },
    });
    expect(screen.container.textContent).toContain("rc-unsupported-harness");
    expect(screen.container.textContent).toContain("Unavailable");
    expect(screen.container.textContent).toContain("More provider instances");
  });

  it("Round C P2-10: disabled Add skill pin carries accessibility hint, radios set aria-checked, and pending submit explains disabled radios", async () => {
    using locked = mountView(skillsManagerFixture.lockedProjectReset);
    expect(inputByLabel(locked, "Add skill pin")?.disabled).toBe(true);
    expect(inputByLabel(locked, "Add skill pin")?.getAttribute("aria-description") ?? "").toContain(
      "Managed policy locks",
    );

    using create = mountView(skillsManagerFixture.creationOptions);
    await create.press("New skill");
    const option = create.button("Project folder")!;
    expect(option.getAttribute("role")).toBe("radio");
    expect(option.getAttribute("aria-checked")).toBe("true");

    typeValue(inputByLabel(create, "Skill name")!, "pending-radio");
    const pending =
      Promise.withResolvers<Awaited<ReturnType<SkillsManagerAdapter["createSkill"]>>>();
    create.adapter.createSkill.mockReturnValueOnce(pending.promise);
    await create.press("Create skill");
    expect(create.button("Project folder")?.disabled).toBe(true);
    expect(create.button("Project folder")?.getAttribute("aria-description")).toContain(
      "Creating skill",
    );
    await act(async () =>
      pending.resolve({
        ok: true,
        value: {
          name: "pending-radio",
          discovered: false,
          pinned: false,
          createdCopy: { kind: "not-discovered-yet" },
        },
      }),
    );
  });

  it("Round E Item 4: rows, Connect details, package tools, and Pull/Publish reviews render model spaceLabel without raw scope IDs", () => {
    const coalesced = skillsManagerFixture.coalesced;
    const row = coalesced.rows.find((item) => item.chips.length > 0)!;
    const olderRow = {
      ...row,
      badges: ["unknown", "incomplete"],
      chips: row.chips.map((chip) => ({ ...chip, summaryStatus: "unknown" as const })),
    };
    using screen = mountView({ ...coalesced, rows: [olderRow] });
    const rowText =
      screen.container.querySelector('[data-testid="legend-list-item"]')?.textContent ?? "";
    expect(rowText).not.toContain("Owner · unknown");
    expect(rowText).not.toContain("Member · unknown");
    expect(rowText).not.toContain("incomplete");

    using named = mountView(skillsManagerFixture.emptyNamedTeamPackage);
    expect(
      named.container.querySelector('[data-testid="legend-list-item"]')?.textContent,
    ).toContain("QA Team");
    expect(named.container.textContent).not.toContain("team:00000000");

    using unresolved = mountView(skillsManagerFixture.emptyUnresolvedTeamPackage);
    const unresolvedRow =
      unresolved.container.querySelector('[data-testid="legend-list-item"]')?.textContent ?? "";
    const unresolvedSheet =
      unresolved.container.querySelector('[data-sheet="true"]')?.textContent ?? "";
    expect(unresolvedRow).toContain("Team space");
    expect(unresolvedRow).not.toContain("team:00000000");
    expect(unresolvedSheet).toContain("Team space");
    expect(unresolvedSheet).not.toContain("team:00000000");

    using pull = mountView(skillsManagerFixture.pull);
    expect(pull.container.textContent).toContain("Space: Personal");

    using publish = mountView(skillsManagerFixture.publish);
    expect(publish.container.textContent).toContain("Space: Personal");
  });

  it("Round E Item 3: package tools follow detail.tools and checkout renders checkoutKind, lockAction, and lockDiagnostic", async () => {
    using dirLoading = mountView(skillsManagerFixture.scopedPackageToolsDirectoryLoading);
    expect(
      dirLoading.container
        .querySelector('[data-package-tool="connect-registry"]')
        ?.getAttribute("data-enabled"),
    ).toBe("false");
    expect(dirLoading.container.textContent).toContain("Checking for updates");

    // Local tools enabled/connected from detail.tools without environment lookup
    const localPkgBase = skillsManagerFixture.package;
    if (localPkgBase.detail?.kind !== "package") throw new Error("Missing package fixture");
    using localTools = mountView({
      ...localPkgBase,
      toolsTarget: { kind: "local", ref: null },
      detail: {
        ...localPkgBase.detail,
        target: { kind: "local", ref: null },
        tools: { enabled: false, reason: "suspended" },
      },
    });
    const projectLib = localTools.container.querySelector('[data-package-tool="project-library"]');
    expect(projectLib?.getAttribute("data-enabled")).toBe("false");
    expect(projectLib?.getAttribute("data-connected")).toBe("true");

    // Checkout: lockCurrent has no write button; registeredCheckoutTools -> Generate lock; lockRegenerate & lockInvalid -> Regenerate lock
    for (const key of [
      "lockCurrent",
      "lockUnreadable",
      "lockBlockedMcp",
      "lockSelectionConflict",
      "checkout",
      "deniedCheckoutPin",
      "oldCheckoutPath",
    ] as const) {
      using screen = mountView(skillsManagerFixture[key]);
      expect(screen.button("Generate lock"), `${key} Generate`).toBeUndefined();
      expect(screen.button("Regenerate lock"), `${key} Regenerate`).toBeUndefined();
      expect(screen.button("Write lock"), `${key} Write`).toBeUndefined();
    }
    using gen = mountView(skillsManagerFixture.registeredCheckoutTools);
    expect(gen.container.textContent).toContain("Registered checkout");
    await gen.press("Generate lock");
    expect(gen.adapter.writeLock).toHaveBeenCalledTimes(1);

    using regen = mountView(skillsManagerFixture.lockRegenerate);
    expect(regen.button("Regenerate lock")?.disabled).toBe(false);
    using invalid = mountView(skillsManagerFixture.lockInvalid);
    expect(invalid.button("Regenerate lock")?.disabled).toBe(false);
    using wt = mountView(skillsManagerFixture.checkout);
    expect(wt.container.textContent).toContain("Worktree checkout");
  });

  it("Round E Item 2: named Connect launch renders all four banner states with Dismiss, no raw scope, and hook forwards connectScope without preselecting", async () => {
    using signedOut = mountView(skillsManagerFixture.namedToolsWaitingForSession);
    expect(signedOut.container.textContent).toContain("Sign in to Connect to open Team space.");
    expect(signedOut.container.textContent).not.toContain("team:00000000");
    await signedOut.press("Dismiss");
    expect(signedOut.adapter.closePackageTools).toHaveBeenCalledTimes(1);

    using checking = mountView(skillsManagerFixture.namedToolsWaitingForDirectory);
    expect(checking.container.textContent).toContain("Checking access to Team space");
    expect(checking.container.textContent).not.toContain("team:00000000");

    using unavailable = mountView(skillsManagerFixture.namedToolsWaitingForKnownTeam);
    expect(unavailable.container.textContent).toContain(
      "Could not load Team spaces to open Team space.",
    );
    expect(unavailable.container.textContent).not.toContain("team:00000000");

    using rejected = mountView(skillsManagerFixture.namedToolsSpaceNotFound);
    expect(rejected.container.textContent).toContain(
      "Could not open Team space: This Connect space was not found in your account.",
    );
    expect(rejected.container.textContent).not.toContain("team:00000000");
    await rejected.press("Dismiss");
    expect(rejected.adapter.closePackageTools).toHaveBeenCalledTimes(1);

    // Settings route forwards teamScope into context.connectScope for named Connect tools without hook preselection/opener
    const stub = makeStubAdapter(skillsManagerFixture.namedToolsWaitingForSession);
    mocks.createSkillsManager.mockReset().mockReturnValue(stub.adapter);
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <SettingsSkillsRouteScreen
              route={{
                params: { requestedTab: "connect", packageTools: true, teamScope: rcTeam },
              }}
            />
          </RegistryContext.Provider>,
        ),
      );
      expect(mocks.createSkillsManager).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({
            requestedTab: "connect",
            packageTools: true,
            connectScope: rcTeam,
          }),
        }),
      );
      expect(stub.adapter.openConnectTools).not.toHaveBeenCalled();
      expect(stub.adapter.setTeamScope).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      registry.dispose();
    }
  });

  it("Round E Item 5: row.tools, localPackageFilterEdit, teamDirectoryRetry, continuation label, and window > 0 drive placement", async () => {
    // Row tools: inventory row omits Package tools even when suspended; chip-less Connect row shows it; coalesced uses per-chip tools
    using searchRows = mountView(skillsManagerFixture.rowToolsSearch);
    const searchItems = [
      ...searchRows.container.querySelectorAll('[data-testid="legend-list-item"]'),
    ];
    expect(searchItems[0]?.textContent).not.toContain("Package tools");
    expect(searchItems[1]?.textContent).toContain("Package tools");
    const rowToolsBtn = searchItems[1]?.querySelector<HTMLButtonElement>(
      'button[aria-label="Package tools"]',
    );
    await act(async () => rowToolsBtn!.click());
    expect(searchRows.adapter.openPackageTools).toHaveBeenCalledWith(
      skillsManagerFixture.rowToolsSearch.rows[1]!.ref,
    );

    using suspendedRows = mountView(skillsManagerFixture.suspendedRowTools);
    const suspItems = [
      ...suspendedRows.container.querySelectorAll('[data-testid="legend-list-item"]'),
    ];
    expect(suspItems[0]?.textContent).not.toContain("Package tools");
    expect(
      suspItems[1]?.querySelector<HTMLButtonElement>('button[aria-label="Package tools"]')
        ?.disabled,
    ).toBe(true);

    using coalescedTools = mountView(skillsManagerFixture.coalescedChooseToolsSpace);
    const chipToolsButtons = [
      ...coalescedTools.container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="legend-list-item"] button[aria-label^="Package tools for "]',
      ),
    ];
    expect(chipToolsButtons).toHaveLength(2);
    expect(
      coalescedTools.container.querySelector(
        '[data-testid="legend-list-item"] button[aria-label="Package tools"]',
      ),
    ).toBeNull();

    // Filter placement from localPackageFilterEdit
    using offered = mountView(skillsManagerFixture.exactPackageFilterOffered);
    expect(inputByLabel(offered, "Filter by package ID")).not.toBeNull();
    expect(offered.button("Apply filter")?.disabled).toBe(false);
    expect(offered.button("Clear filter")).toBeUndefined();

    using suspendedFilter = mountView(skillsManagerFixture.exactPackageFilterSuspended);
    expect(suspendedFilter.button("Apply filter")?.disabled).toBe(true);
    expect(suspendedFilter.button("Clear filter")?.disabled).toBe(true);

    using noFilter = mountView(skillsManagerFixture.savedWorktree);
    expect(inputByLabel(noFilter, "Filter by package ID")).toBeNull();

    // Retry teams from teamDirectoryRetry (null omits even if controls.retryTeams is enabled)
    using failedTeams = mountView(skillsManagerFixture.failedTeamDirectoryRetry);
    await failedTeams.press("Retry teams");
    expect(failedTeams.adapter.retryTeams).toHaveBeenCalledTimes(1);

    using suspendedTeams = mountView(skillsManagerFixture.suspendedTeamDirectoryRetry);
    expect(suspendedTeams.button("Retry teams")?.disabled).toBe(true);

    using healthyTeams = mountView({
      ...skillsManagerFixture.coalesced,
      teamDirectoryRetry: null,
      controls: {
        ...skillsManagerFixture.coalesced.controls,
        retryTeams: { enabled: true, reason: null },
      },
    });
    expect(healthyTeams.button("Retry teams")).toBeUndefined();

    // Continuation label from single progress reason regardless of source.id
    const baseSrc = skillsManagerFixture.savedWorktree.sources[0]!;
    using indexingAny = mountView({
      ...skillsManagerFixture.savedWorktree,
      sources: [{ ...baseSrc, continuation: { enabled: true, reason: null } }],
      sourceProgress: {
        [baseSrc.id]: { mode: "skills" as const, reason: "indexing" as const },
      },
    });
    expect(indexingAny.button("Continue search")).toBeDefined();

    // Pagination banner from snapshot.window > 0 only
    using suspWin = mountView(skillsManagerFixture.suspendedWindow);
    expect(suspWin.button("Back to first results")?.disabled).toBe(true);

    using pageOne = mountView({
      ...skillsManagerFixture.savedWorktree,
      window: 0,
      controls: {
        ...skillsManagerFixture.savedWorktree.controls,
        backToFirstResults: { enabled: true, reason: null },
      },
    });
    expect(pageOne.button("Back to first results")).toBeUndefined();
  });

  it("Round E Item 6: Create seeds defaultLocation and exposes Open from live fileReceipt.createdCopy", async () => {
    using personal = mountView(skillsManagerFixture.personalCreationDefault);
    await personal.press("New skill");
    expect(personal.button("User folder")?.getAttribute("aria-selected")).toBe("true");

    // Live receipt banner: discovered -> Open enabled; other target -> Open disabled (stale); undiscovered -> no Open
    const discReceipt = skillsManagerFixture.discoveredCreateReceipt.fileReceipt;
    if (discReceipt?.kind !== "created" || discReceipt.createdCopy.kind !== "discovered") {
      throw new Error("Missing discoveredCreateReceipt fixture");
    }
    using discBanner = mountView(skillsManagerFixture.discoveredCreateReceipt);
    await discBanner.press("Open");
    expect(discBanner.adapter.openCreatedSkill).toHaveBeenCalledExactlyOnceWith(
      discReceipt.createdCopy.ref,
    );

    using staleBanner = mountView(skillsManagerFixture.createdCopyOtherTarget);
    expect(staleBanner.button("Open")?.disabled).toBe(true);
    expect(staleBanner.button("Open")?.getAttribute("aria-description")).toContain("out of date");

    using undiscBanner = mountView(skillsManagerFixture.undiscoveredCreateReceipt);
    expect(undiscBanner.button("Open")).toBeUndefined();
    expect(undiscBanner.container.textContent).toContain("does not list it yet");

    // Create sheet result view reads LIVE snapshot.fileReceipt.createdCopy for Open
    const createdSnap = {
      ...skillsManagerFixture.creationOptions,
      target: {
        ...skillsManagerFixture.creationOptions.target,
        id: discReceipt.target,
      },
    };
    using createLive = mountView(createdSnap);
    createLive.adapter.createSkill.mockResolvedValueOnce({
      ok: true,
      value: {
        name: discReceipt.name,
        discovered: true,
        pinned: false,
        createdCopy: discReceipt.createdCopy,
      },
    });
    await createLive.press("New skill");
    typeValue(inputByLabel(createLive, "Skill name")!, discReceipt.name);
    await createLive.press("Create skill");
    act(() =>
      createLive.publish({
        ...createdSnap,
        fileReceipt: skillsManagerFixture.createdCopyOtherTarget.fileReceipt,
      }),
    );
    const sheetOpenBtn = () =>
      createLive.container.querySelector<HTMLButtonElement>(
        '[data-sheet="true"][aria-label="New skill"] button[aria-label="Open"]',
      );
    expect(sheetOpenBtn()?.disabled).toBe(true);
    act(() => createLive.publish({ ...createdSnap, fileReceipt: discReceipt }));
    expect(sheetOpenBtn()?.disabled).toBe(false);
    await act(async () => sheetOpenBtn()!.click());
    expect(createLive.adapter.openCreatedSkill).toHaveBeenCalledExactlyOnceWith(
      discReceipt.createdCopy.ref,
    );
  });

  it("Round E Item 7: reload rule checks both revision-without-reload (same bytes) and content-without-revision-change independently", async () => {
    const inv = skillsManagerFixture.inventory;
    const invDetail = inv.detail;
    if (invDetail?.kind !== "inventory" || !invDetail.binding) {
      throw new Error("Missing inventory fixture");
    }
    const invBinding = invDetail.binding;

    // Condition 1: revision changes on refresh without a reload (identical bytes) -> requires review
    using revOnly = mountView(inv);
    await revOnly.press("Edit");
    typeValue(inputByLabel(revOnly, "Skill file content")!, "draft-rev-only");
    act(() =>
      revOnly.publish({
        ...inv,
        detail: {
          ...invDetail,
          binding: { ...invBinding, revision: "rev-changed-by-refresh" },
        },
      }),
    );
    expect(revOnly.adapter.rereadFile).not.toHaveBeenCalled();
    expect(revOnly.button("Save")?.disabled).toBe(true);
    expect(revOnly.container.textContent).toContain("Reloaded file from disk");
    await revOnly.press("Keep my draft");
    expect(revOnly.button("Save")?.disabled).toBe(false);

    // Condition 2: disk content changes without a revision change -> requires review
    using contentOnly = mountView(inv);
    await contentOnly.press("Edit");
    typeValue(inputByLabel(contentOnly, "Skill file content")!, "draft-content-only");
    act(() =>
      contentOnly.publish({
        ...inv,
        detail: { ...invDetail, content: "# Changed bytes same revision\n" },
      }),
    );
    expect(contentOnly.adapter.rereadFile).not.toHaveBeenCalled();
    expect(contentOnly.button("Save")?.disabled).toBe(true);
    expect(contentOnly.container.textContent).toContain("# Changed bytes same revision");
    await contentOnly.press("Keep my draft");
    expect(contentOnly.button("Save")?.disabled).toBe(false);

    // Unchanged stale reload (same revision and same content) does not require re-review
    using unchanged = mountView(inv);
    await unchanged.press("Edit");
    typeValue(inputByLabel(unchanged, "Skill file content")!, "draft-unchanged-disk");
    act(() => unchanged.publish(skillsManagerFixture.staleDetail));
    act(() => unchanged.publish(inv));
    expect(unchanged.button("Save")?.disabled).toBe(false);
    expect(unchanged.container.textContent).not.toContain("Reloaded file from disk");
  });

  it("Round F Item 1 (P1-1): first file edit and Create edit latch synchronously when disconnect commits in the same render", async () => {
    const connectedEnvs = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
    ];
    const dispatchRawInput = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // 1. Settings host: first file edit + disconnect A in the exact same React commit
    using settingsReal = makeRealAdapter({
      ...rcContext(rcEnvA),
      draftProjectId: null,
      requestedTab: "environment",
    });
    mocks.environments = connectedEnvs;
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      selectedTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      selectedIds: null,
      selectedProjectKey: null,
      selectedProjectMembers: [],
    };
    using settingsRoute = mountSettingsRoute(settingsReal);
    try {
      await act(async () => settingsRoute.rerender());
      await openReadyInventory(settingsReal.adapter);
      const editBtn = [...settingsRoute.container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Edit",
      )!;
      await act(async () => editBtn.click());
      const fileInput = inputByLabel(settingsRoute, "Skill file content")!;
      await act(async () => {
        dispatchRawInput(fileInput, "just typed on A");
        mocks.environments = [
          { environmentId: rcEnvA, label: "Machine A", connection: { phase: "disconnected" } },
          { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
        ];
        mocks.settingsFilter = {
          ...mocks.settingsFilter,
          availableTargets: [{ environmentId: rcEnvB }],
          selectedTargets: [{ environmentId: rcEnvB }],
        };
        settingsReal.setOffline(rcEnvA, true);
        settingsRoute.rerender();
      });
      expect(inputByLabel(settingsRoute, "Skill file content")?.value).toBe("just typed on A");
      expect(settingsReal.adapter.getSnapshot().target.environmentId).toBe(rcEnvA);

      // 2. Unscoped root host (SkillsRouteScreen): first file edit + A removed in the same render
      using rootReal = makeRealAdapter({ ...rcContext(rcEnvA), draftProjectId: null });
      mocks.createSkillsManager.mockReset().mockReturnValue(rootReal.adapter);
      mocks.environments = connectedEnvs;
      const rootContainer = document.createElement("div");
      const rootTree = createRoot(rootContainer);
      const renderRoot = () =>
        rootTree.render(
          <RegistryContext.Provider value={rootReal.registry}>
            <SkillsRouteScreen route={{ params: undefined }} />
          </RegistryContext.Provider>,
        );
      try {
        await act(async () => renderRoot());
        await openReadyInventory(rootReal.adapter);
        const rootEditBtn = [...rootContainer.querySelectorAll("button")].find(
          (b) => b.getAttribute("aria-label") === "Edit",
        )!;
        await act(async () => rootEditBtn.click());
        const rootInput = inputByLabel({ container: rootContainer }, "Skill file content")!;
        await act(async () => {
          dispatchRawInput(rootInput, "root typed on A");
          mocks.environments = [
            { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
          ];
          rootReal.setOffline(rcEnvA, true);
          renderRoot();
        });
        expect(inputByLabel({ container: rootContainer }, "Skill file content")?.value).toBe(
          "root typed on A",
        );
        expect(rootReal.adapter.getSnapshot().target.environmentId).toBe(rcEnvA);
      } finally {
        act(() => rootTree.unmount());
      }

      // 3. Settings host: first Create edit + disconnect A in the exact same render
      using createReal = makeRealAdapter({
        ...rcContext(rcEnvA),
        draftProjectId: null,
        requestedTab: "environment",
      });
      mocks.environments = connectedEnvs;
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
        selectedTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      };
      using createRoute = mountSettingsRoute(createReal);
      await act(async () => createRoute.rerender());
      const newSkillBtn = [...createRoute.container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "New skill",
      )!;
      await act(async () => newSkillBtn.click());
      const nameInput = inputByLabel(createRoute, "Skill name")!;
      await act(async () => {
        dispatchRawInput(nameInput, "create-same-render");
        mocks.settingsFilter = {
          ...mocks.settingsFilter,
          availableTargets: [{ environmentId: rcEnvB }],
          selectedTargets: [{ environmentId: rcEnvB }],
        };
        createReal.setOffline(rcEnvA, true);
        createRoute.rerender();
      });
      expect(inputByLabel(createRoute, "Skill name")?.value).toBe("create-same-render");
      expect(createReal.adapter.getSnapshot().target.environmentId).toBe(rcEnvA);
    } finally {
      mocks.environments = [];
    }
  });

  it("Round F Item 2 (P2-1 / Ruling 7): dirty draft passes no Settings menu, clean screen passes unguarded menu, and dirty disconnect stays latched", async () => {
    const rawMenu: AppBarMenu = {
      title: "Filter",
      icon: "line.3.horizontal.decrease",
      items: [
        {
          id: "environments",
          title: "All environments",
          items: [
            { id: "all", title: "All", selected: true, onPress: vi.fn() },
            { id: `environment:${rcEnvA}`, title: "Machine A", selected: true, onPress: vi.fn() },
            { id: `environment:${rcEnvB}`, title: "Machine B", selected: true, onPress: vi.fn() },
          ],
        },
      ],
    };
    using real = makeRealAdapter({
      ...rcContext(rcEnvA),
      draftProjectId: null,
      requestedTab: "environment",
    });
    mocks.alert.mockReset();
    mocks.settingsMenu = rawMenu;
    mocks.environments = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
    ];
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      selectedTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      selectedIds: null,
      selectedProjectKey: null,
      selectedProjectMembers: [],
    };
    using route = mountSettingsRoute(real);
    try {
      await act(async () => route.rerender());
      // Clean screen passes the exact unguarded menu reference
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
      expect(mocks.renderedSettingsMenus[0]).toBe(rawMenu);

      // Opening Edit cleanly keeps the unguarded menu; first dirty edit removes the menu completely
      await openReadyInventory(real.adapter);
      const btn = (label: string) =>
        [...route.container.querySelectorAll("button")].find(
          (b) => b.getAttribute("aria-label") === label,
        );
      await act(async () => btn("Edit")!.click());
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
      typeValue(inputByLabel(route, "Skill file content")!, "dirty hides menu");
      expect(mocks.renderedSettingsMenus).toEqual([]);

      // Disconnect A while dirty: stays latched on A with Save disabled and menu still absent
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvB }],
        selectedTargets: [{ environmentId: rcEnvB }],
      };
      act(() => real.setOffline(rcEnvA, true));
      await act(async () => route.rerender());
      expect(real.adapter.getSnapshot().target.environmentId).toBe(rcEnvA);
      expect(inputByLabel(route, "Skill file content")?.value).toBe("dirty hides menu");
      expect(btn("Save")?.disabled).toBe(true);
      expect(mocks.renderedSettingsMenus).toEqual([]);

      // Closing the dirty sheet via Discard restores the unguarded menu and moves to B
      await act(async () => btn("Close Review")!.click());
      expect(mocks.alert).not.toHaveBeenCalled();
      expect(route.container.textContent).toContain("Discard unsaved changes?");
      await act(async () => btn("Discard")!.click());
      await act(async () => route.rerender());
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
      expect(mocks.renderedSettingsMenus[0]).toBe(rawMenu);
      expect(real.adapter.getSnapshot().target.environmentId).toBe(rcEnvB);

      // Same for Create: dirty Create hides menu, clean close restores it
      await act(async () => btn("New skill")!.click());
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
      typeValue(inputByLabel(route, "Skill name")!, "dirty-create");
      expect(mocks.renderedSettingsMenus).toEqual([]);
      await act(async () => btn("Close New skill")!.click());
      await act(async () => btn("Discard")!.click());
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
    } finally {
      mocks.environments = [];
      mocks.settingsMenu = null;
    }
  });

  it("Round F Item 3 (P1-3 / Ruling 8): double close shows one in-sheet question, Keep editing recovers, and replacing the sheet clears confirmation", async () => {
    using screen = mountView(skillsManagerFixture.creationOptions);
    await screen.press("New skill");
    typeValue(inputByLabel(screen, "Skill name")!, "old-create");

    // 1. Separate-turn double close attempts show ONE in-sheet confirmation and zero native Alerts
    await screen.press("Cancel");
    expect(screen.triggerBack()).toBe(true);
    await screen.press("Close New skill");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(screen.container.querySelectorAll('[role="alert"][aria-live="assertive"]')).toHaveLength(
      1,
    );

    // 2. Keep editing dismisses the confirmation so the next close asks again, then Discard closes
    await screen.press("Keep editing");
    expect(screen.container.textContent).not.toContain("Discard new skill?");
    expect(screen.triggerBack()).toBe(true);
    expect(screen.container.textContent).toContain("Discard new skill?");
    await screen.press("Discard");
    expect(inputByLabel(screen, "Skill name")).toBeNull();

    // 3. Reopening Create mounts a fresh sheet with no leftover confirmation
    await screen.press("New skill");
    typeValue(inputByLabel(screen, "Skill name")!, "replacement-create");
    expect(screen.container.textContent).not.toContain("Discard new skill?");
    expect(inputByLabel(screen, "Skill name")?.value).toBe("replacement-create");

    // 4. File detail sheet enforces one confirmation and drops it when replaced
    using fileScreen = mountView(skillsManagerFixture.inventory);
    await fileScreen.press("Edit");
    typeValue(inputByLabel(fileScreen, "Skill file content")!, "file-one");
    await fileScreen.press("Close Review");
    expect(fileScreen.triggerBack()).toBe(true);
    expect(
      fileScreen.container.querySelectorAll('[role="alert"][aria-live="assertive"]'),
    ).toHaveLength(1);
    act(() => fileScreen.publish({ ...skillsManagerFixture.inventory, detail: null }));
    act(() => fileScreen.publish(skillsManagerFixture.inventory));
    expect(fileScreen.container.textContent).not.toContain("Discard unsaved changes?");
    await fileScreen.press("Edit");
    typeValue(inputByLabel(fileScreen, "Skill file content")!, "file-two");
    expect(fileScreen.adapter.closeDetail).not.toHaveBeenCalled();
    expect(inputByLabel(fileScreen, "Skill file content")?.value).toBe("file-two");
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("Round F Item 5 (P2-2): chip-less Connect detail places Open Package tools from detail.tools without choose-source prompt", async () => {
    const sample = skillsManagerFixture.emptyNamedTeamPackage;
    const row = sample.rows.find((entry) => entry.ref.kind === "connect")!;
    expect(row.chips).toHaveLength(0);
    expect(row.tools.enabled).toBe(true);

    using chipless = mountView({
      ...sample,
      toolsTarget: null,
      detail: {
        kind: "connect",
        row,
        action: null,
        tools: row.tools,
        remoteActions: [],
        spaceLabel: row.spaceLabel!,
      },
    });
    const sheet = chipless.container.querySelector('[data-sheet="true"]')!;
    expect(sheet.textContent).toContain("QA Team");
    expect(sheet.textContent).not.toContain("Select a source space above");
    expect(sheet.textContent).not.toContain("Source space");
    expect(chipless.button("Pull revision")).toBeUndefined();
    expect(chipless.button("Remove revision")).toBeUndefined();
    const toolsBtn = sheet.querySelector<HTMLButtonElement>(
      'button[aria-label="Open Package tools"]',
    );
    expect(toolsBtn?.disabled).toBe(false);
    await act(async () => toolsBtn!.click());
    expect(chipless.adapter.openPackageTools).toHaveBeenCalledExactlyOnceWith(row.ref);

    // Multi-chip detail with no selection still shows choose-source guidance and hides not-applicable tools
    const coalesced = skillsManagerFixture.coalesced;
    const multiRow = coalesced.rows.find((entry) => entry.chips.length > 1)!;
    using multiUnselected = mountView({
      ...coalesced,
      detail: {
        kind: "connect",
        row: multiRow,
        action: null,
        tools: { enabled: false, reason: "not-applicable" },
        remoteActions: multiRow.connectActions,
      },
    });
    const multiSheet = multiUnselected.container.querySelector('[data-sheet="true"]')!;
    expect(multiSheet.textContent).toContain("Choose a source space");
    expect(multiSheet.textContent).toContain(
      "Select a source space above before pulling or opening Package tools.",
    );
    expect(multiUnselected.button("Open Package tools")).toBeUndefined();
  });

  it("Round F Item 6 (P2-4): cold exact-package link applies after its explicit project arrives, and manual Clear before arrival stays cleared", async () => {
    const filter = LibraryPackageId.make("example.linked");
    const linkParams = {
      environmentId: rcEnvA,
      savedThreadId: null,
      draftProjectId: rcProject,
      isScratch: false,
      requestedTab: "library" as const,
      localPackageFilter: filter,
    };

    // 1. Cold link arrives before held projects hydrate; once project arrives, filter applies and later Clear stays cleared
    using real = makeRealAdapter(
      {
        environmentId: rcEnvA,
        savedThreadId: null,
        draftProjectId: rcProject,
        isScratch: false,
        requestedTab: "library",
      },
      (name) => (name === "list" ? Effect.succeed({ items: [], nextCursor: null }) : undefined),
    );
    const heldProjects = real.getProjects();
    real.setProjects([]);
    mocks.environments = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
    ];
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }],
      selectedTargets: [{ environmentId: rcEnvA }],
    };
    using route = mountSettingsRoute(real, linkParams);
    try {
      await act(async () => route.rerender());
      expect(real.adapter.getSnapshot().target.project).toBeNull();
      expect(real.adapter.getSnapshot().localPackageFilterEdit?.apply.enabled).toBe(false);

      await act(async () => real.setProjects(heldProjects));
      expect(real.adapter.getSnapshot().target.project?.projectId).toBe(rcProject);
      expect(real.adapter.getSnapshot().localPackageFilterEdit?.apply.enabled).toBe(true);
      expect(real.adapter.getSnapshot().localPackageFilterEdit?.applied).toBe(filter);

      // Manual Clear after acceptance stays cleared across re-renders
      const clearBtn = [...route.container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Clear filter",
      )!;
      await act(async () => clearBtn.click());
      expect(real.adapter.getSnapshot().localPackageFilterEdit?.applied).toBeNull();
      await act(async () => route.rerender());
      expect(real.adapter.getSnapshot().localPackageFilterEdit?.applied).toBeNull();
    } finally {
      mocks.environments = [];
    }

    // 2. Manual Clear before apply becomes enabled cancels the pending route filter so arrival stays cleared
    const base = skillsManagerFixture.exactPackageFilterOffered;
    const beforeArrival: SkillsManagerSnapshot = {
      ...base,
      localPackageFilterEdit: {
        applied: LibraryPackageId.make("stale.pkg"),
        apply: { enabled: false, reason: "checking" },
        clear: { enabled: true, reason: null },
      },
    };
    const stub = makeStubAdapter(beforeArrival);
    mocks.createSkillsManager.mockReset().mockReturnValue(stub.adapter);
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <SettingsSkillsRouteScreen route={{ params: linkParams }} />
          </RegistryContext.Provider>,
        ),
      );
      expect(stub.adapter.setLocalPackageFilter).not.toHaveBeenCalledWith(filter);
      const clearBtn = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Clear filter",
      )!;
      await act(async () => clearBtn.click());
      expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledWith(null);
      stub.adapter.setLocalPackageFilter.mockClear();

      // Now the project arrives (apply becomes enabled, applied is null): pending route filter must NOT re-apply
      await act(async () =>
        stub.publish({
          ...base,
          localPackageFilterEdit: {
            applied: null,
            apply: { enabled: true, reason: null },
            clear: null,
          },
        }),
      );
      expect(stub.adapter.setLocalPackageFilter).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      registry.dispose();
    }
  });

  it("Round F Item 7 (P3-2): whitespace-only input in Create counts as dirty on close and clearing back to empty is clean", async () => {
    using screen = mountView(skillsManagerFixture.creationOptions);
    await screen.press("New skill");
    typeValue(inputByLabel(screen, "Skill instructions")!, "  ");
    await screen.press("Close New skill");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(screen.container.textContent).toContain("Discard new skill?");
    expect(inputByLabel(screen, "Skill instructions")?.value).toBe("  ");
    await screen.press("Keep editing");

    // Clearing back to the initial empty string makes the form clean again
    typeValue(inputByLabel(screen, "Skill instructions")!, "");
    await screen.press("Close New skill");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(inputByLabel(screen, "Skill instructions")).toBeNull();
  });

  it("Round G Item 2 (P3-1): no fixture snapshot leaks a raw team:<uuid> in visible text or accessibility labels, and Local publish uses team.spaceLabel", () => {
    const rawTeamPattern = /team:[0-9a-f]{8}-/i;
    const leaks: string[] = [];
    for (const key of ALL_FIXTURE_KEYS) {
      using screen = mountView(skillsManagerFixture[key]);
      const visible = screen.container.textContent ?? "";
      const a11y = [...screen.container.querySelectorAll("[aria-label], [aria-description]")]
        .map(
          (el) =>
            `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("aria-description") ?? ""}`,
        )
        .join(" ");
      if (rawTeamPattern.test(visible) || rawTeamPattern.test(a11y)) {
        leaks.push(key);
      }
    }
    expect(leaks).toEqual([]);

    // Local detail publish destinations format team.spaceLabel (including unresolved-team and legacy-team)
    const localSnap = skillsManagerFixture.local;
    const baseTeam = skillsManagerFixture.emptyUnresolvedTeamPackage.teams[0]!;
    const publishReady = { enabled: true as const, reason: null };
    using localWithTeams = mountView({
      ...localSnap,
      teams: [
        {
          ...baseTeam,
          ref: { ...baseTeam.ref, scope: "private" as const },
          displayName: "raw-ignored-personal",
          spaceLabel: { kind: "personal" as const },
          publish: publishReady,
        },
        {
          ...baseTeam,
          ref: { ...baseTeam.ref, scope: "team" as const },
          displayName: "raw-ignored-legacy",
          spaceLabel: { kind: "legacy-team" as const },
          publish: publishReady,
        },
        {
          ...baseTeam,
          ref: { ...baseTeam.ref, scope: rcTeam },
          displayName: rcTeam,
          spaceLabel: { kind: "unresolved-team" as const },
          publish: publishReady,
        },
      ],
    });
    expect(localWithTeams.button("Publish to Personal")).toBeDefined();
    expect(localWithTeams.button("Publish to Team")).toBeDefined();
    expect(localWithTeams.button("Publish to Team space")).toBeDefined();
    expect(localWithTeams.container.textContent).not.toMatch(rawTeamPattern);
  });

  it("Round G Item 3: initial pending/checking banner before observation renders as any other checking banner with Dismiss", async () => {
    using beforeObs = mountView(skillsManagerFixture.namedToolsBeforeObservation);
    using directoryChecking = mountView(skillsManagerFixture.namedToolsWaitingForDirectory);

    for (const screen of [beforeObs, directoryChecking]) {
      expect(screen.container.textContent).toContain("Checking access to Team space…");
      expect(screen.container.textContent).not.toContain("team:00000000");
      expect(screen.container.textContent).not.toContain("Team spaces could not be refreshed");
      expect(screen.button("Retry teams")).toBeUndefined();
      expect(screen.button("Dismiss")?.disabled).toBe(false);
    }

    await beforeObs.press("Dismiss");
    expect(beforeObs.adapter.closePackageTools).toHaveBeenCalledTimes(1);

    using noConfig = mountView(skillsManagerFixture.namedToolsWaitingForAddress);
    expect(noConfig.container.textContent).toContain(
      "Could not open Team space: Connect is not configured in this build.",
    );
    expect(noConfig.container.textContent).not.toContain("team:00000000");
    await noConfig.press("Dismiss");
    expect(noConfig.adapter.closePackageTools).toHaveBeenCalledTimes(1);
  });

  it("Round H Item 1 (P1): dirty latch holds full launch inputs across shared Settings scope changes and new sibling checkouts", async () => {
    const rawMenu: AppBarMenu = {
      title: "Filter",
      icon: "line.3.horizontal.decrease",
      items: [],
    };
    const alternate = ProjectId.make("rh-other-project");
    const sibling = ProjectId.make("rh-sibling-project");

    // 1. Shared Settings scope change while editing File or Create keeps the draft on rcProject
    for (const kind of ["file", "create"] as const) {
      using real = makeRealAdapter({ ...rcContext(rcEnvA), requestedDriver: undefined });
      real.setProjects([
        ...real.getProjects(),
        {
          environmentId: rcEnvA,
          projectId: alternate,
          title: "Other",
          workspaceRoot: "/other-checkout",
        },
      ]);
      mocks.alert.mockReset();
      mocks.settingsMenu = rawMenu;
      mocks.environments = [
        { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      ];
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvA }],
        selectedTargets: [{ environmentId: rcEnvA }],
        selectedProjectKey: "first",
        selectedProjectMembers: [{ environmentId: rcEnvA, id: rcProject }],
      };
      using route = mountSettingsRoute(real);
      try {
        await act(async () => route.rerender());
        expect(real.adapter.getSnapshot().target.project?.projectId).toBe(rcProject);
        const btn = (label: string) =>
          [...route.container.querySelectorAll("button")].find(
            (b) => b.getAttribute("aria-label") === label || b.textContent === label,
          );
        if (kind === "file") await openReadyInventory(real.adapter);
        await act(async () => btn(kind === "file" ? "Edit" : "New skill")!.click());
        const inputLabel = kind === "file" ? "Skill file content" : "Skill name";
        typeValue(inputByLabel(route, inputLabel)!, "draft on first project");
        expect(mocks.renderedSettingsMenus).toEqual([]);

        mocks.settingsFilter = {
          ...mocks.settingsFilter,
          selectedProjectKey: "other",
          selectedProjectMembers: [{ environmentId: rcEnvA, id: alternate }],
        };
        await act(async () => route.rerender());
        expect(inputByLabel(route, inputLabel)?.value).toBe("draft on first project");
        expect(real.adapter.getSnapshot().target.project?.projectId).toBe(rcProject);
        expect(mocks.renderedSettingsMenus).toEqual([]);

        // Releasing the draft applies the latest Settings scope and restores the menu
        await act(async () => btn(kind === "file" ? "Close Review" : "Close New skill")!.click());
        await act(async () => btn("Discard")!.click());
        await act(async () => route.rerender());
        expect(real.adapter.getSnapshot().target.project?.projectId).toBe(alternate);
        expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
      } finally {
        mocks.environments = [];
        mocks.settingsMenu = null;
        mocks.settingsFilter = {
          ...mocks.settingsFilter,
          selectedProjectKey: null,
          selectedProjectMembers: [],
        };
      }
    }

    // 2. Registering a sibling checkout in the same Settings group keeps the dirty File open on rcProject
    using real = makeRealAdapter({ ...rcContext(rcEnvA), requestedDriver: undefined });
    const existing = { environmentId: rcEnvA, id: rcProject };
    mocks.alert.mockReset();
    mocks.settingsMenu = rawMenu;
    mocks.environments = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
    ];
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }],
      selectedTargets: [{ environmentId: rcEnvA }],
      selectedProjectKey: "same-repository",
      selectedProjectMembers: [existing],
    };
    using route = mountSettingsRoute(real);
    try {
      await act(async () => route.rerender());
      await openReadyInventory(real.adapter);
      const btn = (label: string) =>
        [...route.container.querySelectorAll("button")].find(
          (b) => b.getAttribute("aria-label") === label || b.textContent === label,
        );
      await act(async () => btn("Edit")!.click());
      typeValue(inputByLabel(route, "Skill file content")!, "draft while a checkout is registered");

      await act(async () => {
        real.setProjects([
          ...real.getProjects(),
          {
            environmentId: rcEnvA,
            projectId: sibling,
            title: "Sibling",
            workspaceRoot: "/sibling-checkout",
          },
        ]);
        mocks.settingsFilter = {
          ...mocks.settingsFilter,
          selectedProjectMembers: [existing, { environmentId: rcEnvA, id: sibling }],
        };
        route.rerender();
      });
      expect(real.adapter.getSnapshot().target.project?.projectId).toBe(rcProject);
      expect(inputByLabel(route, "Skill file content")?.value).toBe(
        "draft while a checkout is registered",
      );

      // Releasing the draft lets the 2-member group launch context apply
      await act(async () => btn("Close Review")!.click());
      await act(async () => btn("Discard")!.click());
      await act(async () => route.rerender());
      expect(real.adapter.getSnapshot().target.project).toBeNull();
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
    } finally {
      mocks.environments = [];
      mocks.settingsMenu = null;
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
    }
  });

  it("Round H Item 2 (Ruling 8): in-sheet leave confirmation replaces Alert.alert for File and Create with focus return and replacement cleanup", async () => {
    const rawMenu: AppBarMenu = {
      title: "Filter",
      icon: "line.3.horizontal.decrease",
      items: [],
    };
    const triggerBack = () => {
      let handled = false;
      act(() => {
        for (const listener of [...mocks.backListeners].toReversed()) {
          if (listener()) {
            handled = true;
            break;
          }
        }
      });
      return handled;
    };

    // 1. File sheet on real Settings route: Close, prevented dismiss, Android Back, Keep editing focus return, Discard, and Cancel edit
    using real = makeRealAdapter({ ...rcContext(rcEnvA), requestedDriver: undefined });
    mocks.alert.mockReset();
    mocks.announceForAccessibility.mockReset();
    mocks.settingsMenu = rawMenu;
    mocks.environments = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
    ];
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      selectedTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
      selectedProjectKey: null,
      selectedProjectMembers: [],
    };
    using route = mountSettingsRoute(real);
    document.body.appendChild(route.container);
    try {
      await act(async () => route.rerender());
      await openReadyInventory(real.adapter);
      const btn = (label: string) =>
        [...route.container.querySelectorAll("button")].find(
          (b) => b.getAttribute("aria-label") === label || b.textContent === label,
        );
      const alerts = () => [
        ...route.container.querySelectorAll('[role="alert"][aria-live="assertive"]'),
      ];

      await act(async () => btn("Edit")!.click());
      const fileEditor = inputByLabel(route, "Skill file content")!;
      typeValue(fileEditor, "unsaved file draft");
      expect(mocks.renderedSettingsMenus).toEqual([]);

      // Repeated close attempts (Close + prevented native dismiss + Android Back) show ONE in-sheet confirmation and never call Alert.alert
      await act(async () => {
        btn("Close Review")!.click();
        btn("Native dismiss Review")!.click();
      });
      expect(triggerBack()).toBe(true);
      expect(mocks.alert).not.toHaveBeenCalled();
      expect(alerts()).toHaveLength(1);
      expect((alerts()[0] as HTMLElement).style.marginTop).toBe(
        process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "12px" : "68px",
      );
      expect(alerts()[0]!.textContent).toContain("Discard unsaved changes?");
      expect(alerts()[0]!.textContent).toContain("Your edits to this skill have not been saved.");
      if (process.env.T3_MOBILE_TEST_PLATFORM !== "android") {
        expect(mocks.announceForAccessibility).toHaveBeenCalledTimes(1);
      }

      // Keep editing clears confirmation, preserves text & latch, and returns focus to the editor
      await act(async () => btn("Keep editing")!.click());
      expect(alerts()).toHaveLength(0);
      expect(inputByLabel(route, "Skill file content")?.value).toBe("unsaved file draft");
      expect(mocks.renderedSettingsMenus).toEqual([]);
      expect(document.activeElement).toBe(inputByLabel(route, "Skill file content"));

      // In-editor Cancel raises the same in-sheet confirmation; Discard exits edit mode without closing sheet and releases latch
      await act(async () => btn("Cancel")!.click());
      expect(alerts()).toHaveLength(1);
      await act(async () => btn("Discard")!.click());
      expect(alerts()).toHaveLength(0);
      expect(inputByLabel(route, "Skill file content")).toBeNull();
      expect(real.adapter.getSnapshot().detail?.kind).toBe("inventory");
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);

      // Android Back raises confirmation; Discard closes detail sheet and releases latch
      await act(async () => btn("Edit")!.click());
      typeValue(inputByLabel(route, "Skill file content")!, "second file draft");
      expect(triggerBack()).toBe(true);
      expect(alerts()).toHaveLength(1);
      await act(async () => btn("Discard")!.click());
      expect(real.adapter.getSnapshot().detail).toBeNull();
      expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);
      expect(mocks.alert).not.toHaveBeenCalled();
    } finally {
      route.container.remove();
      mocks.environments = [];
      mocks.settingsMenu = null;
    }

    // 2. Replacing File detail removes any open confirmation with it
    using replaceScreen = mountView(skillsManagerFixture.inventory);
    await replaceScreen.press("Edit");
    typeValue(inputByLabel(replaceScreen, "Skill file content")!, "before-replace");
    await replaceScreen.press("Close Review");
    expect(replaceScreen.container.textContent).toContain("Discard unsaved changes?");
    act(() => replaceScreen.publish({ ...skillsManagerFixture.inventory, detail: null }));
    act(() => replaceScreen.publish(skillsManagerFixture.inventory));
    expect(replaceScreen.container.textContent).not.toContain("Discard unsaved changes?");
    expect(mocks.alert).not.toHaveBeenCalled();

    // 3. Create sheet: prevented dismiss + Android Back + Keep editing focus return + Discard + replacement cleanup
    using createScreen = mountView(skillsManagerFixture.creationOptions);
    document.body.appendChild(createScreen.container);
    try {
      mocks.announceForAccessibility.mockReset();
      await createScreen.press("New skill");
      typeValue(inputByLabel(createScreen, "Skill instructions")!, "create body text");
      await createScreen.press("Native dismiss New skill");
      expect(createScreen.triggerBack()).toBe(true);
      await createScreen.press("Close New skill");
      const createAlerts = createScreen.container.querySelectorAll(
        '[role="alert"][aria-live="assertive"]',
      );
      expect(createAlerts).toHaveLength(1);
      expect((createAlerts[0] as HTMLElement).style.marginTop).toBe(
        process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "12px" : "68px",
      );
      expect(createAlerts[0]!.textContent).toContain("Discard new skill?");
      expect(createAlerts[0]!.textContent).toContain("Your unsaved text will be lost.");
      expect(mocks.alert).not.toHaveBeenCalled();
      if (process.env.T3_MOBILE_TEST_PLATFORM !== "android") {
        expect(mocks.announceForAccessibility).toHaveBeenCalledTimes(1);
      }

      await createScreen.press("Keep editing");
      expect(createScreen.container.textContent).not.toContain("Discard new skill?");
      expect(inputByLabel(createScreen, "Skill instructions")?.value).toBe("create body text");
      expect(document.activeElement).toBe(inputByLabel(createScreen, "Skill instructions"));

      expect(createScreen.triggerBack()).toBe(true);
      await createScreen.press("Discard");
      expect(inputByLabel(createScreen, "Skill instructions")).toBeNull();

      // Reopening Create starts fresh with no confirmation
      await createScreen.press("New skill");
      expect(createScreen.container.textContent).not.toContain("Discard new skill?");
      expect(mocks.alert).not.toHaveBeenCalled();
    } finally {
      createScreen.container.remove();
    }
  });

  it("Round H Item 3 (P2): pending, cleared, and user-cleared exact-package seeds never travel to another machine or project", async () => {
    const linkFilter = LibraryPackageId.make("example.linked");
    const emptyLibrary = (name: string) =>
      name === "list" ? Effect.succeed({ items: [], nextCursor: null }) : undefined;
    const baseLibraryContext: SkillsLaunchContext = {
      environmentId: rcEnvA,
      savedThreadId: null,
      draftProjectId: rcProject,
      isScratch: false,
      requestedTab: "library",
    };

    // 1. "pending" and "cleared" machine fallback (A -> B) never apply the route filter to B
    for (const kind of ["pending", "cleared"] as const) {
      using real = makeRealAdapter(baseLibraryContext, emptyLibrary);
      if (kind === "pending") {
        real.setProjects(real.getProjects().filter((project) => project.environmentId !== rcEnvA));
      }
      mocks.environments = [
        { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
        { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
      ];
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
        selectedTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
      using route = mountSettingsRoute(real, {
        draftProjectId: rcProject,
        requestedTab: "library",
        localPackageFilter: linkFilter,
      });
      try {
        await act(async () => route.rerender());
        expect(real.adapter.getSnapshot().target.environmentId).toBe(rcEnvA);
        if (kind === "cleared") {
          expect(real.adapter.getSnapshot().localPackageFilterEdit?.applied).toBe(linkFilter);
          const clearBtn = [...route.container.querySelectorAll("button")].find(
            (b) => b.getAttribute("aria-label") === "Clear filter",
          )!;
          await act(async () => clearBtn.click());
        } else {
          expect(real.adapter.getSnapshot().localPackageFilterEdit?.apply.enabled).toBe(false);
        }
        expect(real.adapter.getSnapshot().localPackageFilterEdit?.applied).toBeNull();

        await act(async () => {
          mocks.environments = [
            { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
          ];
          mocks.settingsFilter = {
            ...mocks.settingsFilter,
            availableTargets: [{ environmentId: rcEnvB }],
            selectedTargets: [{ environmentId: rcEnvB }],
          };
          real.setOffline(rcEnvA, true);
          route.rerender();
        });
        expect(real.adapter.getSnapshot().target.environmentId).toBe(rcEnvB);
        expect(real.adapter.getSnapshot().localPackageFilterEdit?.apply.enabled).toBe(true);
        expect(real.adapter.getSnapshot().localPackageFilterEdit?.applied).toBeNull();
      } finally {
        mocks.environments = [];
      }
    }

    // 2. "user-cleared exact seed" project switch (rcProject -> alternate on A) does not re-arm the route filter
    const alternate = ProjectId.make("rh-library-alternate");
    using projectReal = makeRealAdapter(baseLibraryContext, emptyLibrary);
    projectReal.setProjects([
      ...projectReal.getProjects(),
      {
        environmentId: rcEnvA,
        projectId: alternate,
        title: "Other",
        workspaceRoot: "/other-checkout",
      },
    ]);
    mocks.environments = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
    ];
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }],
      selectedTargets: [{ environmentId: rcEnvA }],
      selectedProjectKey: "first",
      selectedProjectMembers: [{ environmentId: rcEnvA, id: rcProject }],
    };
    using projectRoute = mountSettingsRoute(
      projectReal,
      resolveLibraryDeepLinkParams({ packageId: linkFilter, packageTools: false }),
    );
    try {
      await act(async () => projectRoute.rerender());
      expect(projectReal.adapter.getSnapshot().localPackageFilterEdit?.applied).toBe(linkFilter);
      const clearBtn = [...projectRoute.container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Clear filter",
      )!;
      await act(async () => clearBtn.click());
      expect(projectReal.adapter.getSnapshot().localPackageFilterEdit?.applied).toBeNull();

      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        selectedProjectKey: "other",
        selectedProjectMembers: [{ environmentId: rcEnvA, id: alternate }],
      };
      await act(async () => projectRoute.rerender());
      expect(projectReal.adapter.getSnapshot().target.project?.projectId).toBe(alternate);
      expect(projectReal.adapter.getSnapshot().localPackageFilterEdit?.applied).toBeNull();
    } finally {
      mocks.environments = [];
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
    }

    // 3. Typing in the exact filter while acceptance is outstanding cancels the link seed
    const stub = makeStubAdapter(skillsManagerFixture.exactPackageFilterOffered);
    mocks.createSkillsManager.mockReset().mockReturnValue(stub.adapter);
    mocks.environments = [
      { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
    ];
    mocks.settingsFilter = {
      ...mocks.settingsFilter,
      availableTargets: [{ environmentId: rcEnvA }],
      selectedTargets: [{ environmentId: rcEnvA }],
    };
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderStub = () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SettingsSkillsRouteScreen
            route={{
              params: {
                draftProjectId: rcProject,
                requestedTab: "library",
                localPackageFilter: linkFilter,
              },
            }}
          />
        </RegistryContext.Provider>,
      );
    try {
      await act(async () => renderStub());
      expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledExactlyOnceWith(linkFilter);
      typeValue(inputByLabel({ container }, "Filter by package ID")!, "typed.manually");
      stub.adapter.setLocalPackageFilter.mockClear();
      await act(async () => renderStub());
      expect(stub.adapter.setLocalPackageFilter).not.toHaveBeenCalled();
      const applyBtn = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Apply filter",
      )!;
      await act(async () => applyBtn.click());
      expect(stub.adapter.setLocalPackageFilter).toHaveBeenCalledExactlyOnceWith("typed.manually");
    } finally {
      act(() => root.unmount());
      registry.dispose();
      mocks.environments = [];
    }
  });

  it("Round I Item 1 (P2): blank Create opened on A latches A after fallback to B, and deferred registration keeps its event-time launch", async () => {
    const envAContext: SkillsLaunchContext = {
      environmentId: rcEnvA,
      savedThreadId: null,
      draftProjectId: null,
      isScratch: false,
      requestedTab: "environment",
    };

    // 1. Blank Create opened on A on both Settings and root hosts still latches A after clean fallback to B
    for (const host of ["settings", "root"] as const) {
      using real = makeRealAdapter(envAContext);
      mocks.createSkillsManager.mockReset().mockReturnValue(real.adapter);
      mocks.environments = [
        { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
        { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
      ];
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
        selectedTargets: [{ environmentId: rcEnvA }, { environmentId: rcEnvB }],
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
      const container = document.createElement("div");
      const root = createRoot(container);
      const render = () =>
        root.render(
          <RegistryContext.Provider value={real.registry}>
            {host === "settings" ? (
              <SettingsSkillsRouteScreen route={{ params: undefined }} />
            ) : (
              <SkillsRouteScreen route={{ params: undefined }} />
            )}
          </RegistryContext.Provider>,
        );
      try {
        await act(async () => render());
        const btn = (label: string) =>
          [...container.querySelectorAll("button")].find(
            (b) => b.getAttribute("aria-label") === label || b.textContent === label,
          );
        await act(async () => btn("New skill")!.click());
        const createSheet = () => container.querySelector('[data-sheet][aria-label="New skill"]');
        expect(createSheet()?.textContent).toContain("Machine A");

        await act(async () => {
          mocks.environments = [
            { environmentId: rcEnvB, label: "Machine B", connection: { phase: "connected" } },
          ];
          mocks.settingsFilter = {
            ...mocks.settingsFilter,
            availableTargets: [{ environmentId: rcEnvB }],
            selectedTargets: [{ environmentId: rcEnvB }],
          };
          real.setOffline(rcEnvA, true);
          render();
        });
        expect(real.adapter.getSnapshot().target.environmentId).toBe(rcEnvB);
        expect(createSheet()?.textContent).toContain("Machine A");

        typeValue(inputByLabel({ container }, "Skill name")!, "created for A");
        expect(inputByLabel({ container }, "Skill name")?.value).toBe("created for A");
        expect(real.adapter.getSnapshot().target.environmentId).toBe(rcEnvA);
        expect(createSheet()?.textContent).not.toContain("active machine or checkout changed");
      } finally {
        act(() => root.unmount());
        mocks.environments = [];
      }
    }

    // 2. Deferred dirty/clean/dirty transition rebased over a higher-priority commit keeps event-time launch A
    const container = document.createElement("div");
    const root = createRoot(container);
    const launchA = { context: envAContext };
    const launchB = { context: { ...envAContext, environmentId: rcEnvB } };
    let register: ReturnType<typeof useSkillsDirtyTargetLatch>["onDraftTargetChange"];
    const commits: { environmentId: EnvironmentId; dirty: boolean }[] = [];
    function LatchProbe({ launch }: { readonly launch: typeof launchA }) {
      const { activeLaunch, isDirty, onDraftTargetChange } = useSkillsDirtyTargetLatch(launch);
      useLayoutEffect(() => {
        register = onDraftTargetChange;
        commits.push({ environmentId: activeLaunch.context.environmentId, dirty: isDirty });
      }, [activeLaunch, isDirty, onDraftTargetChange]);
      return null;
    }
    try {
      await act(async () => root.render(<LatchProbe launch={launchA} />));
      expect(commits.at(-1)).toEqual({ environmentId: rcEnvA, dirty: false });
      await act(async () => {
        startTransition(() => {
          register!("file", launchA);
          register!("file", null);
          register!("file", launchA);
        });
        flushSync(() => root.render(<LatchProbe launch={launchB} />));
        expect(commits.at(-1)).toEqual({ environmentId: rcEnvB, dirty: false });
      });
      expect(commits.at(-1)).toEqual({ environmentId: rcEnvA, dirty: true });
    } finally {
      act(() => root.unmount());
    }
  });

  it("Round I Item 2 (P2): leave confirmation clears on every transition to clean (restore text, Save, Create, Create another)", async () => {
    // 1. Clean/dirty/dirty on both File and Create does not revive the dismissed question
    for (const kind of ["file", "create"] as const) {
      const file = kind === "file";
      const inventory = skillsManagerFixture.inventory;
      if (inventory.detail?.kind !== "inventory") throw new Error("Missing file fixture");
      using screen = mountView(
        file
          ? { ...inventory, detail: { ...inventory.detail, content: "unchanged" } }
          : skillsManagerFixture.creationOptions,
      );
      await screen.press(file ? "Edit" : "New skill");
      const label = file ? "Skill file content" : "Skill name";
      const title = file ? "Discard unsaved changes?" : "Discard new skill?";
      const original = inputByLabel(screen, label)!.value;
      typeValue(inputByLabel(screen, label)!, "new draft");
      await screen.press(file ? "Close Review" : "Close New skill");
      expect(screen.container.textContent).toContain(title);

      typeValue(inputByLabel(screen, label)!, original);
      expect(screen.container.textContent).not.toContain(title);

      typeValue(inputByLabel(screen, label)!, "next draft");
      expect(inputByLabel(screen, label)?.value).toBe("next draft");
      expect(screen.container.textContent).not.toContain(title);
    }

    const rawMenu: AppBarMenu = { title: "Filter", icon: "line.3.horizontal.decrease", items: [] };
    const envAContext: SkillsLaunchContext = {
      environmentId: rcEnvA,
      savedThreadId: null,
      draftProjectId: null,
      isScratch: false,
      requestedTab: "environment",
    };

    // 2. Successful Save retires the question before another edit of the same file
    {
      const save = Promise.withResolvers<{ filePath: string; revision: string }>();
      using real = makeRealAdapter(envAContext, (name) =>
        name === "writeActivePromptSkill" ? Effect.promise(() => save.promise) : undefined,
      );
      using saveFile = vi.spyOn(real.adapter, "saveFile");
      mocks.settingsMenu = rawMenu;
      mocks.environments = [
        { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      ];
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvA }],
        selectedTargets: [{ environmentId: rcEnvA }],
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
      using route = mountSettingsRoute(real);
      try {
        await act(async () => route.rerender());
        await openReadyInventory(real.adapter);
        const btn = (label: string) =>
          [...route.container.querySelectorAll("button")].find(
            (b) => b.getAttribute("aria-label") === label || b.textContent === label,
          );
        await act(async () => btn("Edit")!.click());
        typeValue(inputByLabel(route, "Skill file content")!, "saved edit");
        await act(async () => btn("Save")!.click());
        await act(async () => btn("Close Review")!.click());
        expect(route.container.textContent).toContain("Discard unsaved changes?");

        await act(async () => {
          save.resolve({ filePath: "/checkout-a/SKILL.md", revision: "saved-ri-2" });
          expect((await saveFile.mock.results[0]!.value).ok).toBe(true);
        });
        expect(inputByLabel(route, "Skill file content")).toBeNull();
        expect(route.container.textContent).not.toContain("Discard unsaved changes?");
        expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);

        await act(async () => btn("Edit")!.click());
        typeValue(inputByLabel(route, "Skill file content")!, "second edit");
        expect(mocks.renderedSettingsMenus).toEqual([]);
        expect(route.container.textContent).not.toContain("Discard unsaved changes?");
      } finally {
        mocks.environments = [];
        mocks.settingsMenu = null;
      }
    }

    // 3. Successful Create retires the question before Create another
    {
      const create = Promise.withResolvers<{ name: string; discovered: boolean }>();
      using real = makeRealAdapter(envAContext, (name) =>
        name === "createActivePromptSkill" ? Effect.promise(() => create.promise) : undefined,
      );
      using createSkill = vi.spyOn(real.adapter, "createSkill");
      mocks.settingsMenu = rawMenu;
      mocks.environments = [
        { environmentId: rcEnvA, label: "Machine A", connection: { phase: "connected" } },
      ];
      mocks.settingsFilter = {
        ...mocks.settingsFilter,
        availableTargets: [{ environmentId: rcEnvA }],
        selectedTargets: [{ environmentId: rcEnvA }],
        selectedProjectKey: null,
        selectedProjectMembers: [],
      };
      using route = mountSettingsRoute(real);
      try {
        await act(async () => route.rerender());
        const btn = (label: string) =>
          [...route.container.querySelectorAll("button")].find(
            (b) => b.getAttribute("aria-label") === label || b.textContent === label,
          );
        await act(async () => btn("New skill")!.click());
        typeValue(inputByLabel(route, "Skill name")!, "created-ri-2");
        await act(async () => btn("Create skill")!.click());
        await act(async () => btn("Close New skill")!.click());
        expect(route.container.textContent).toContain("Discard new skill?");

        await act(async () => {
          create.resolve({ name: "created-ri-2", discovered: false });
          expect((await createSkill.mock.results[0]!.value).ok).toBe(true);
        });
        expect(inputByLabel(route, "Skill name")).toBeNull();
        expect(route.container.textContent).not.toContain("Discard new skill?");
        expect(mocks.renderedSettingsMenus).toEqual([rawMenu]);

        await act(async () => btn("Create another")!.click());
        typeValue(inputByLabel(route, "Skill name")!, "new creation");
        expect(mocks.renderedSettingsMenus).toEqual([]);
        expect(route.container.textContent).not.toContain("Discard new skill?");
      } finally {
        mocks.environments = [];
        mocks.settingsMenu = null;
      }
    }
  });
});

it.each([skillsOperationFixture.readyLink, null])(
  "uses one Sheet for placement reviews and History (%j)",
  (operation) => {
    const snapshot = { ...skillsManagerFixture.draft, detail: null };
    using screen = mountView(snapshot);
    act(() =>
      screen.publish({
        ...snapshot,
        operation,
        operationHistory: skillsOperationHistoryFixture.view,
      }),
    );
    expect(screen.container.querySelectorAll("[data-sheet]")).toHaveLength(1);
  },
);

it("supplies native random bytes to the Skills controller", async () => {
  const stub = makeStubAdapter(skillsManagerFixture.draft);
  mocks.createSkillsManager.mockReset().mockReturnValue(stub.adapter);
  using registry = {
    value: AtomRegistry.make(),
    [Symbol.dispose]() {
      this.value.dispose();
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  function Probe({ fileViewer }: { fileViewer?: "thread" | "thread-and-draft" }) {
    useSkillsManager({ context: { ...rcContext(), ...(fileViewer && { fileViewer }) } });
    return null;
  }
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry.value}>
        <Probe />
      </RegistryContext.Provider>,
    ),
  );
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry.value}>
        <Probe fileViewer="thread-and-draft" />
      </RegistryContext.Provider>,
    ),
  );
  expect(stub.adapter.setContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ fileViewer: "thread-and-draft" }),
  );
  act(() => root.unmount());
  const [{ randomBytes }] = mocks.createSkillsManager.mock.calls[0]!;
  expect(randomBytes).toEqual(expect.any(Function));
  const context = { ...rcContext(), requestedTab: "environment" as const };
  using real = makeRealAdapter(
    context,
    (name) =>
      name === "previewSkillOperation"
        ? Effect.succeed({
            kind: "ready",
            action: { kind: "setup" },
            direction: "forward",
            reviewId: "a".repeat(32),
            expiresAt: 1,
            operationClass: "filesystem",
            undo: { available: false },
            readiness: [],
            targets: [],
          })
        : undefined,
    { randomBytes },
  );
  real.adapter.setVisible(true);
  const [offer] = real.adapter.getSnapshot().scopeOperations;
  if (!offer) throw new Error("Missing Setup offer");
  await real.adapter.openOperation(offer.id);
  expect(real.adapter.getSnapshot().operation).toMatchObject({
    state: "ready",
    confirm: { enabled: true },
  });
});

it("replaces Create with the review, puts Confirm outside the scroller, and sends the rendered token", async () => {
  const snapshot = { ...skillsManagerFixture.creationOptions, detail: null };
  using screen = mountView(snapshot);
  await screen.press("New skill");
  expect(screen.container.querySelectorAll("[data-sheet]")).toHaveLength(1);
  act(() => screen.publish({ ...snapshot, operation: skillsOperationFixture.ready }));
  expect(screen.container.querySelectorAll("[data-sheet]")).toHaveLength(1);
  expect(screen.button("Copy")?.getAttribute("aria-checked")).toBe("true");
  await screen.press("Link");
  expect(screen.adapter.setOperationChoice).toHaveBeenLastCalledWith({ mode: "link" });
  const link = {
    ...skillsOperationFixture.readyLink,
    confirmToken: "fixture-link-confirm" as SkillsOperationConfirmToken,
  };
  act(() => screen.publish({ ...snapshot, operation: link }));
  expect(screen.container.textContent).toContain(
    "Some providers may skip links outside the checkout.",
  );
  expect(screen.container.textContent).toContain("Claude needs a skill directory alias");
  expect(screen.button("Confirm")?.closest("[data-scroll]")).toBeNull();
  await screen.press("Confirm");
  expect(screen.adapter.confirmOperation).toHaveBeenCalledWith(link.confirmToken);
});

it("describes a Git rule kept by Forget even if the existing link stays on disk", () => {
  const operation = {
    ...skillsOperationFixture.readyLink,
    title: { ...skillsOperationFixture.readyLink.title, intent: "forget" as const },
    targets: skillsOperationFixture.readyLink.targets.map((target) => ({
      ...target,
      before: "link" as const,
    })),
  };
  using screen = mountView({ ...skillsManagerFixture.draft, operation });
  expect(screen.container.textContent).toContain(
    "because another link or operation still uses it.",
  );
});

it("renders interruption and repair actions from the snapshot", async () => {
  const snapshot = {
    ...skillsManagerFixture.draft,
    detail: null,
    controls: {
      ...skillsManagerFixture.draft.controls,
      openOperationHistory: { enabled: true, reason: null },
    } as const,
    operation: { ...skillsOperationFixture.interrupted, tryAgain: null },
  };
  using screen = mountView(snapshot);
  expect(screen.container.textContent).toContain("The outcome is unknown.");
  expect(screen.button("Try again")).toBeUndefined();
  expect(screen.button("Confirm")).toBeUndefined();
  await screen.press("Operation History");
  expect(screen.adapter.openOperationHistory).toHaveBeenCalledOnce();

  const correctiveCommand = "git rm --cached .agents/skills/review";
  act(() =>
    screen.publish({
      ...snapshot,
      operation: { ...skillsOperationFixture.refusedOverwrite, correctiveCommand },
    }),
  );
  expect(
    [...screen.container.querySelectorAll("[data-selectable]")].some(
      (node) => node.textContent === correctiveCommand,
    ),
  ).toBe(true);
  await screen.press("Overwrite local edits");
  expect(screen.adapter.setOperationChoice).toHaveBeenLastCalledWith({ overwriteEdited: true });

  act(() => screen.publish({ ...snapshot, operation: skillsOperationFixture.readyRepair }));
  expect(screen.container.textContent).toContain("The original checkout is no longer registered.");
  await screen.press("Acknowledge");
  expect(screen.adapter.setOperationChoice).toHaveBeenLastCalledWith({
    disposition: "acknowledge",
  });

  act(() =>
    screen.publish({
      ...snapshot,
      operation: {
        ...skillsOperationFixture.ready,
        setupKeepsDirectories: true,
        choices: {
          ...skillsOperationFixture.ready.choices,
          claudeAlias: { value: false, capability: { enabled: true, reason: null } },
        },
      },
    }),
  );
  expect(screen.container.textContent).toContain(
    "Undo keeps the directories created during setup.",
  );
  await screen.press("Set up Claude alias");
  expect(screen.adapter.setOperationChoice).toHaveBeenLastCalledWith({ claudeAlias: true });
});

it("keeps History outside the scroll view and retries both page and initial failures", async () => {
  const snapshot = {
    ...skillsManagerFixture.draft,
    detail: null,
    operationHistory: skillsOperationHistoryFixture.view,
  };
  using screen = mountView(snapshot);
  expect(
    screen.container.querySelector("[data-history-list]")?.closest("[data-scroll]"),
  ).toBeNull();
  const page =
    Promise.withResolvers<
      Awaited<ReturnType<SkillsManagerParityAdapter["loadMoreOperationHistory"]>>
    >();
  screen.adapter.loadMoreOperationHistory.mockReturnValueOnce(page.promise);
  act(() => {
    mocks.reachHistoryEnd?.();
    mocks.reachHistoryEnd?.();
  });
  expect(screen.adapter.loadMoreOperationHistory).toHaveBeenCalledOnce();
  await act(async () => page.resolve({ ok: false, error: "offline" }));
  await screen.press("Retry loading more");
  expect(screen.adapter.loadMoreOperationHistory).toHaveBeenCalledTimes(2);
  act(() =>
    screen.publish({
      ...snapshot,
      operationHistory: { status: "error", error: "offline", items: [], more: null },
    }),
  );
  const retry = [
    ...screen.container.querySelectorAll<HTMLButtonElement>("[data-history-list] button"),
  ].find((button) => button.textContent === "Retry");
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expect(screen.adapter.openOperationHistory).toHaveBeenCalledOnce();
});

it("shows placement parity and uses the model's clear and reopen commands", async () => {
  using counts = mountView(skillsManagerParityFixture.tabCounts);
  expect(
    [...counts.container.querySelectorAll('[role="tab"]')].some((tab) =>
      /\(\d+\+?\)/u.test(tab.textContent ?? ""),
    ),
  ).toBe(true);
  using delivery = mountView(skillsManagerParityFixture.deliveredInventory);
  expect(delivery.container.textContent).toContain("Delivered by T3");
  const reopenSnapshot = skillsManagerParityFixture.localToolsReopen;
  using reopen = mountView({
    ...reopenSnapshot,
    unlistedPlacements: [
      {
        id: "p",
        name: { kind: "package", displayName: "Unlisted package" },
        mode: "link",
        intent: "unlinked",
        observation: "missing",
        operations: [],
      },
    ],
  });
  expect(reopen.container.textContent).toContain("Unlisted package");
  await reopen.press("Reopen Package tools");
  expect(reopen.adapter.reopenLocalTools).toHaveBeenCalledOnce();
  using clear = mountView(skillsManagerParityFixture.clearSelection);
  await clear.press("Clear all");
  expect(clear.adapter.previewSelectionIntent).toHaveBeenCalledWith("clear");
});

it("opens the model-validated draft file in NewTaskFile after closing the sheet", async () => {
  const snapshot = skillsManagerParityFixture.draftOpenFile;
  using screen = mountView(snapshot);
  const target = {
    kind: "draft",
    environmentId: snapshot.target.environmentId,
    projectId: rcProject,
    cwd: "/checkout",
    path: "/repo/.agents/skills/review/SKILL.md",
  } as const;
  screen.adapter.openInventoryFile.mockReturnValue({ ok: true, value: target });
  mocks.navigate.mockClear();
  await screen.press("Open file");
  expect(screen.adapter.closeDetail).toHaveBeenCalledOnce();
  expect(mocks.navigate).toHaveBeenCalledWith("NewTaskFile", {
    environmentId: target.environmentId,
    cwd: target.cwd,
    path: ["", "repo", ".agents", "skills", "review", "SKILL.md"],
  });
});

it("routes sheet close back to History, intercepts submitting dismiss, and clears Q8 file draft", async () => {
  const snapshot = { ...skillsManagerFixture.draft, detail: null };
  using screen = mountView(snapshot);
  act(() =>
    screen.publish({
      ...snapshot,
      operation: skillsOperationFixture.readyLink,
      operationHistory: skillsOperationHistoryFixture.view,
    }),
  );
  const sheet = screen.container.querySelector("[data-sheet]");
  expect(sheet?.getAttribute("data-prevent-native-dismiss")).toBe("true");
  await screen.press("Native dismiss Install · Link");
  expect(screen.adapter.closeOperation).toHaveBeenCalledOnce();
  expect(screen.adapter.closeOperationHistory).not.toHaveBeenCalled();

  act(() =>
    screen.publish({
      ...snapshot,
      operation: { state: "submitting", title: skillsOperationFixture.ready.title },
    }),
  );
  const submittingSheet = screen.container.querySelector("[data-sheet]");
  expect(submittingSheet?.getAttribute("data-prevent-native-dismiss")).toBe("true");
  await screen.press("Native dismiss Install · Copy");
  expect(screen.adapter.closeOperation).toHaveBeenCalledTimes(2);

  const inventory = skillsManagerFixture.inventory;
  if (inventory.detail?.kind !== "inventory") throw new Error("Missing file fixture");
  const detail = { ...inventory.detail, operations: [], content: "unchanged" };
  const container = document.createElement("div");
  const root = createRoot(container);
  const onDraftTargetChange = vi.fn();
  const launch = { context: rcContext() };
  const stub = makeStubAdapter({ ...withOperationDefaults(inventory), detail });
  try {
    await act(async () =>
      root.render(
        <SkillsManagerView
          adapter={stub.adapter}
          activeLaunch={launch}
          onDraftTargetChange={onDraftTargetChange}
        />,
      ),
    );
    const editBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => editBtn!.click());
    const textarea = container.querySelector(
      'input[aria-label="Skill file content"]',
    ) as HTMLInputElement;
    typeValue(textarea, "edited");
    expect(onDraftTargetChange).toHaveBeenCalledWith("file", launch);
    act(() =>
      stub.publish({
        ...withOperationDefaults(inventory),
        detail,
        operation: skillsOperationFixture.ready,
      }),
    );
    expect(container.querySelector('input[aria-label="Skill file content"]')).toBeNull();
    expect(onDraftTargetChange).toHaveBeenLastCalledWith("file", null);
  } finally {
    act(() => root.unmount());
  }
});

it("shows inline feedback only when a failed placement call leaves the snapshot unchanged", async () => {
  const snapshot = {
    ...skillsManagerFixture.draft,
    detail: null,
    controls: {
      ...skillsManagerFixture.draft.controls,
      openOperationHistory: { enabled: true, reason: null },
    } as const,
    operationHistory: skillsOperationHistoryFixture.view,
  };
  using screen = mountView(snapshot);
  const refresh =
    Promise.withResolvers<Awaited<ReturnType<SkillsManagerParityAdapter["refreshOperation"]>>>();
  screen.adapter.refreshOperation.mockReturnValueOnce(refresh.promise);
  const historyRefresh = [
    ...screen.container.querySelectorAll<HTMLButtonElement>("[data-history-list] button"),
  ].find((node) => node.textContent === "Refresh");
  expect(historyRefresh).toBeDefined();
  await act(async () => historyRefresh!.click());
  await act(async () => refresh.resolve({ ok: false, error: "offline" }));
  expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Offline. Check your connection and try again.",
  );
  await screen.press("Close Operation History");
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();

  act(() =>
    screen.publish({
      ...snapshot,
      operationHistory: null,
      operation: skillsOperationFixture.ready,
    }),
  );
  screen.adapter.confirmOperation.mockImplementationOnce(async () => {
    screen.publish({
      ...snapshot,
      operationHistory: null,
      operation: skillsOperationFixture.interrupted,
    });
    return { ok: false, error: "operation-failed" };
  });
  await screen.press("Confirm");
  expect(screen.container.textContent).toContain("The outcome is unknown.");
  expect(
    [...screen.container.querySelectorAll('[role="alert"]')].some((node) =>
      node.textContent?.includes("Offline"),
    ),
  ).toBe(false);

  const pending = Promise.withResolvers<{ ok: false; error: "target-changed" }>();
  act(() => screen.publish({ ...snapshot, operationHistory: null, operation: null }));
  screen.adapter.openOperationHistory.mockImplementationOnce(() => {
    screen.publish({
      ...snapshot,
      operationHistory: null,
      operation: { state: "preparing", title: skillsOperationFixture.ready.title },
    });
    return pending.promise;
  });
  await screen.press("Operation History");
  act(() => screen.publish({ ...snapshot, operationHistory: null, operation: null }));
  await act(async () => pending.resolve({ ok: false, error: "target-changed" }));
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});
