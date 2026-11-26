import { ThreadToolsSnapshot } from "@t3tools/contracts";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import * as Schema from "effect/Schema";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    fontScale: 1,
    platformOS: "ios" as "ios" | "android",
    announceForAccessibility: vi.fn(),
    lastLayoutHandler: null as
      | ((event: { nativeEvent: { layout: { width: number } } }) => void)
      | null,
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platformOS;
    },
  },
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => mocks.announceForAccessibility(message),
  },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: mocks.fontScale }),
  View: ({
    children,
    testID,
    className,
    onLayout,
    accessibilityLiveRegion,
  }: {
    children?: ReactNode;
    testID?: string;
    className?: string;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    accessibilityLiveRegion?: string;
  }) => {
    if (onLayout) mocks.lastLayoutHandler = onLayout;
    return (
      <div
        data-testid={testID}
        data-classname={className}
        aria-live={accessibilityLiveRegion === "polite" ? "polite" : undefined}
      >
        {children}
      </div>
    );
  },
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityRole,
    accessibilityLabel,
    accessibilityHint,
    accessibilityState,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    accessibilityState?: { expanded?: boolean; disabled?: boolean };
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      role={accessibilityRole}
      data-role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-description={accessibilityHint}
      aria-expanded={accessibilityState?.expanded}
      disabled={disabled ?? accessibilityState?.disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityLiveRegion,
    className,
  }: {
    children?: ReactNode;
    accessibilityLiveRegion?: string;
    className?: string;
  }) => (
    <span
      data-classname={className}
      aria-live={accessibilityLiveRegion === "polite" ? "polite" : undefined}
    >
      {children}
    </span>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    size,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    size?: "default" | "compact";
    onPress?: () => void;
  }) => (
    <button
      type="button"
      data-ui-button="true"
      data-size={size ?? "default"}
      aria-label={accessibilityLabel ?? label}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

import { AgentToolsSection, type AgentToolsSectionProps } from "./AgentToolsSection";

const decodeSnapshot = Schema.decodeUnknownSync(ThreadToolsSnapshot);

function renderSection(
  props: AgentToolsSectionProps,
  options?: { readonly platformOS?: "ios" | "android" },
) {
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.fontScale = 1;
  mocks.platformOS = options?.platformOS ?? "ios";
  mocks.announceForAccessibility.mockReset();
  mocks.lastLayoutHandler = null;

  const container = document.createElement("div");
  const root = createRoot(container);
  const draw = (next: AgentToolsSectionProps) =>
    act(() => root.render(<AgentToolsSection {...next} />));
  draw(props);

  return {
    container,
    rerender: draw,
    layoutWidth(width: number) {
      expect(mocks.lastLayoutHandler).not.toBeNull();
      act(() => mocks.lastLayoutHandler!({ nativeEvent: { layout: { width } } }));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      actEnv.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("starts collapsed with a named disclosure button and renders no body or switch controls", () => {
  const onToggleExpanded = vi.fn();
  using screen = renderSection({
    state: { status: "collapsed" },
    expanded: false,
    onToggleExpanded,
  });

  const disclosure = screen.container.querySelector('button[aria-expanded="false"]');
  expect(disclosure).not.toBeNull();
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools");
  expect(screen.container.textContent).not.toContain("Default");
  expect(screen.container.textContent).not.toContain("Browser preview");
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();

  act(() => (disclosure as HTMLButtonElement).click());
  expect(onToggleExpanded).toHaveBeenCalledOnce();
});

it("keeps disclosure and Refresh/Retry separately focusable, keeps focus across retry, and announces outcomes", () => {
  const onToggleExpanded = vi.fn();
  const onRefresh = vi.fn();
  using screen = renderSection({
    state: threadToolsReadFixtures.readTimeout.state,
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });

  const disclosure = screen.container.querySelector(
    'button[aria-expanded="true"]',
  ) as HTMLButtonElement | null;
  const retryButton = screen.container.querySelector(
    'button[data-ui-button="true"]',
  ) as HTMLButtonElement | null;

  expect(disclosure).not.toBeNull();
  expect(retryButton).not.toBeNull();
  // Disclosure and Retry are siblings, not nested inside each other.
  expect(disclosure?.contains(retryButton!)).toBe(false);
  expect(retryButton?.getAttribute("aria-label")).toBe("Retry loading tools");
  expect(retryButton?.getAttribute("data-size")).toBe("default");

  act(() => retryButton!.click());
  expect(onRefresh).toHaveBeenCalledOnce();

  // Transition to loading while keeping the same button DOM node mounted (focus preserved).
  screen.rerender({
    state: { status: "loading" },
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });
  const loadingButton = screen.container.querySelector(
    'button[data-ui-button="true"]',
  ) as HTMLButtonElement | null;
  expect(loadingButton).toBe(retryButton);
  expect(loadingButton?.disabled).toBe(true);
  expect(screen.container.textContent).toContain("Loading thread tools…");

  // Transition to ready and verify announcement + re-enabled Refresh button on the same node.
  screen.rerender({
    state: threadToolsReadFixtures.ownerWarm.state,
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });
  const refreshButton = screen.container.querySelector(
    'button[data-ui-button="true"]',
  ) as HTMLButtonElement | null;
  expect(refreshButton).toBe(retryButton);
  expect(refreshButton?.disabled).toBe(false);
  expect(refreshButton?.getAttribute("aria-label")).toBe("Refresh tools");
  if (process.env.T3_MOBILE_TEST_PLATFORM === "android") {
    expect(screen.container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "Tools loaded. 2 toolkits.",
    );
  } else {
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith("Tools loaded. 2 toolkits.");
  }
});

it("keeps an Android polite live region mounted with settled success text across first expand and retry", () => {
  const onToggleExpanded = vi.fn();
  const onRefresh = vi.fn();
  using screen = renderSection(
    {
      state: { status: "loading" },
      expanded: true,
      onToggleExpanded,
      onRefresh,
    },
    { platformOS: "android" },
  );

  const liveRegion = screen.container.querySelector('[aria-live="polite"]');
  expect(liveRegion).not.toBeNull();
  expect(liveRegion?.textContent).toContain("Loading thread tools…");

  // Settling to ready updates the same polite live region so TalkBack announces success.
  screen.rerender({
    state: threadToolsReadFixtures.ownerWarm.state,
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });
  expect(screen.container.querySelector('[aria-live="polite"]')).toBe(liveRegion);
  expect(liveRegion?.textContent).toContain("Tools loaded. 2 toolkits.");

  // Retry flow: error -> loading -> ready keeps the live region and action button mounted.
  screen.rerender({
    state: threadToolsReadFixtures.readTimeout.state,
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });
  const retryButton = screen.container.querySelector(
    'button[data-ui-button="true"]',
  ) as HTMLButtonElement | null;
  expect(retryButton).not.toBeNull();
  expect(liveRegion?.textContent).toContain("Reading thread tools timed out.");

  act(() => retryButton!.click());
  expect(onRefresh).toHaveBeenCalledOnce();

  screen.rerender({
    state: { status: "loading" },
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });
  expect(screen.container.querySelector('button[data-ui-button="true"]')).toBe(retryButton);
  expect(liveRegion?.textContent).toContain("Loading thread tools…");

  screen.rerender({
    state: threadToolsReadFixtures.ownerWarm.state,
    expanded: true,
    onToggleExpanded,
    onRefresh,
  });
  expect(screen.container.querySelector('button[data-ui-button="true"]')).toBe(retryButton);
  expect(screen.container.querySelector('[aria-live="polite"]')).toBe(liveRegion);
  expect(liveRegion?.textContent).toContain("Tools loaded. 2 toolkits.");
  if (process.env.T3_MOBILE_TEST_PLATFORM === "android") {
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  }
});

it("renders owner warm inventory, expands groups to show tools, and renders zero switches across all 13 fixtures", () => {
  for (const [name, fixture] of Object.entries(threadToolsReadFixtures)) {
    using screen = renderSection({
      state: fixture.state,
      expanded: true,
      onToggleExpanded: () => {},
      onRefresh: fixture.target === "direct" ? () => {} : undefined,
      environmentLabel: "Mac Studio",
    });
    expect(screen.container.querySelector('[role="switch"]'), name).toBeNull();
    expect(screen.container.querySelector('input[type="checkbox"]'), name).toBeNull();
    expect(screen.container.textContent, name).not.toContain("Reset to default");
  }

  using ownerScreen = renderSection({
    state: threadToolsReadFixtures.ownerWarm.state,
    expanded: true,
    onToggleExpanded: () => {},
    onRefresh: () => {},
  });
  expect(ownerScreen.container.textContent).toContain("Active T3 tool connection");
  expect(ownerScreen.container.textContent).toContain(
    "12 entries in provider initialization list (may include MCP)",
  );
  expect(ownerScreen.container.textContent).toContain("Reported familiar names: read, glob");
  expect(ownerScreen.container.textContent).toContain("Partial · ");
  expect(ownerScreen.container.textContent).toContain("@scope/name:connector");
  expect(ownerScreen.container.textContent).toContain("Server 2");
  expect(ownerScreen.container.textContent).toContain("plugin@marketplace");
  expect(ownerScreen.container.textContent).toContain(
    "The setting applies to new calls. The agent may still show an older list.",
  );

  // Tool details appear only after expanding the Browser preview group.
  expect(ownerScreen.container.textContent).not.toContain("preview_status");
  const browserGroupButton = [
    ...ownerScreen.container.querySelectorAll('button[aria-expanded="false"]'),
  ].find((button) => button.getAttribute("aria-label")?.includes("Browser preview"));
  expect(browserGroupButton).toBeDefined();
  act(() => (browserGroupButton as HTMLButtonElement).click());
  expect(ownerScreen.container.textContent).toContain("preview_status");
  expect(ownerScreen.container.textContent).toContain("Conditional at call time");
});

it("omits provider details for narrow roles and shows unknown descriptor count on future wire snapshots", () => {
  using narrowScreen = renderSection({
    state: threadToolsReadFixtures.teamViewer.state,
    expanded: true,
    onToggleExpanded: () => {},
    onRefresh: () => {},
  });
  expect(narrowScreen.container.textContent).toContain("Browser preview");
  expect(narrowScreen.container.textContent).not.toContain("Provider");
  expect(narrowScreen.container.textContent).not.toContain("@scope/name:connector");
  expect(narrowScreen.container.textContent).not.toContain("Server 2");

  const decodedFuture = decodeSnapshot(threadToolsFutureDescriptorFixture.wire);
  using futureScreen = renderSection({
    state: { status: "ready", snapshot: decodedFuture },
    expanded: true,
    onToggleExpanded: () => {},
    onRefresh: () => {},
  });
  expect(futureScreen.container.textContent).toContain("2 unrecognized tools or groups omitted.");
});

it("renders passive linked summary and never shows Refresh or a Default badge when summary is absent", () => {
  using linkedWithSummary = renderSection({
    state: threadToolsReadFixtures.linked.state,
    expanded: true,
    onToggleExpanded: () => {},
    environmentLabel: "Mac Studio",
  });
  expect(linkedWithSummary.container.textContent).toContain("Browser preview");
  expect(linkedWithSummary.container.textContent).toContain("1 unrecognized toolkit is off.");
  expect(linkedWithSummary.container.textContent).toContain(
    "Connect to Mac Studio to inspect full thread tools.",
  );
  expect(linkedWithSummary.container.querySelector('button[data-ui-button="true"]')).toBeNull();

  using linkedOlderPeer = renderSection({
    state: threadToolsReadFixtures.olderPeer.state,
    expanded: true,
    onToggleExpanded: () => {},
    environmentLabel: "Mac Studio",
  });
  expect(linkedOlderPeer.container.textContent).toContain(
    "Toolkit status is unknown on this linked view.",
  );
  expect(linkedOlderPeer.container.textContent).not.toContain("Default");
  expect(linkedOlderPeer.container.querySelector('button[data-ui-button="true"]')).toBeNull();
});

it("stacks rows at split width and switches to horizontal rows at wide unfolded width", () => {
  using screen = renderSection({
    state: threadToolsReadFixtures.ownerWarm.state,
    expanded: true,
    onToggleExpanded: () => {},
    onRefresh: () => {},
  });

  // Initial width 0 (and narrow split width 280) renders stacked.
  expect(screen.container.querySelector('[data-testid="agent-tools-stacked"]')).not.toBeNull();
  screen.layoutWidth(280);
  expect(screen.container.querySelector('[data-testid="agent-tools-stacked"]')).not.toBeNull();

  // Wide unfolded width (420) switches to horizontal layout.
  screen.layoutWidth(420);
  expect(screen.container.querySelector('[data-testid="agent-tools-wide"]')).not.toBeNull();

  // Keeping previous sample visible during refresh (loading with previous) and error with previous.
  const refreshState: ThreadToolsReadState = {
    status: "loading",
    previous: threadToolsReadFixtures.ownerWarm.state.snapshot,
  };
  screen.rerender({
    state: refreshState,
    expanded: true,
    onToggleExpanded: () => {},
    onRefresh: () => {},
  });
  expect(screen.container.textContent).toContain(
    "Refreshing thread tools. Showing the previous sample.",
  );
  expect(screen.container.textContent).toMatch(/Earlier sample.*#4/);
  expect(screen.container.textContent).toContain("Active T3 tool connection");
});
