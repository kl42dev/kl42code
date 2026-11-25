import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    focused: true,
    appState: "active" as "active" | "background" | "inactive",
    appStateListeners: new Set<() => void>(),
    inspectorMounts: 0,
    inspectorUnmounts: 0,
  },
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return mocks.appState;
    },
    addEventListener: (_event: string, listener: () => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: Slot,
  View: Slot,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => mocks.focused,
  useNavigation: () => ({ goBack: vi.fn(), navigate: vi.fn(), dispatch: vi.fn() }),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button aria-label={accessibilityLabel ?? label} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../native/SelectableMarkdownText", () => ({ SelectableMarkdownText: () => null }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/linkedThread", () => ({
  useLinkedThreadView: () => ({ view: null, error: null, retry: vi.fn() }),
  useConnectLinkedEnvironment: () => ({ state: { phase: "idle" }, connect: vi.fn() }),
}));
vi.mock("../../state/peerLinks", () => ({ peerLinkEnvironment: { threadItem: vi.fn() } }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null, isPending: false, refresh: vi.fn() }),
}));
vi.mock("../files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("./ReadOnlyComposerBar", () => ({ ReadOnlyComposerBar: Slot }));
vi.mock("./thread-inspector-header", () => ({ ThreadInspectorHeader: () => null }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => vi.fn() }));
vi.mock("./AgentInspector", async () => {
  const { useEffect } = await import("react");
  return {
    LinkedAgentInspector: () => {
      useEffect(() => {
        mocks.inspectorMounts += 1;
        return () => {
          mocks.inspectorUnmounts += 1;
        };
      }, []);
      return <div data-testid="linked-agent-inspector">Linked Tasks</div>;
    },
  };
});

import { LinkedThreadView } from "./LinkedThreadSheet";

let root: Root;
let container: HTMLDivElement;

const target = {
  viaEnvironmentId: EnvironmentId.make("env-via"),
  environmentId: EnvironmentId.make("env-remote"),
  threadId: ThreadId.make("thread-1"),
  label: "Remote Mac",
  title: "Child thread",
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.focused = true;
  mocks.appState = "active";
  mocks.appStateListeners.clear();
  mocks.inspectorMounts = 0;
  mocks.inspectorUnmounts = 0;
});

afterEach(() => {
  act(() => root.unmount());
});

describe("LinkedThreadView Tasks lifetime gating", () => {
  it("unmounts LinkedAgentInspector on route blur and app background, and remounts when visible again", () => {
    act(() => root.render(<LinkedThreadView target={target} />));
    expect(mocks.inspectorMounts).toBe(0);

    // Open Agent panel.
    const openBtn = container.querySelector(
      'button[aria-label="Open agent panel"]',
    ) as HTMLButtonElement;
    act(() => openBtn.click());
    expect(mocks.inspectorMounts).toBe(1);
    expect(mocks.inspectorUnmounts).toBe(0);

    // Route blur unmounts LinkedAgentInspector (releasing its linked Tasks stream).
    mocks.focused = false;
    act(() => root.render(<LinkedThreadView target={target} />));
    expect(mocks.inspectorUnmounts).toBe(1);

    // Refocus remounts LinkedAgentInspector because showAgent stays true.
    mocks.focused = true;
    act(() => root.render(<LinkedThreadView target={target} />));
    expect(mocks.inspectorMounts).toBe(2);

    // App background unmounts LinkedAgentInspector.
    act(() => {
      mocks.appState = "background";
      for (const listener of mocks.appStateListeners) listener();
    });
    expect(mocks.inspectorUnmounts).toBe(2);

    // Returning to foreground remounts it.
    act(() => {
      mocks.appState = "active";
      for (const listener of mocks.appStateListeners) listener();
    });
    expect(mocks.inspectorMounts).toBe(3);

    // Closing Agent panel unmounts it.
    const closeBtn = container.querySelector(
      'button[aria-label="Close agent panel"]',
    ) as HTMLButtonElement;
    act(() => closeBtn.click());
    expect(mocks.inspectorUnmounts).toBe(3);
  });
});
