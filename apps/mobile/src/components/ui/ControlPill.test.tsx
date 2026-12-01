import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testPlatform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";

const mocks = vi.hoisted(() => ({
  platformOs: (process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios") as
    | "android"
    | "ios",
  lastPressableProps: null as Record<string, unknown> | null,
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platformOs;
    },
  },
  Pressable: (props: {
    readonly accessibilityLabel?: string;
    readonly accessibilityHint?: string | undefined;
    readonly accessibilityState?: unknown;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
    readonly children?: ReactNode;
  }) => {
    mocks.lastPressableProps = props as unknown as Record<string, unknown>;
    return (
      <button
        type="button"
        data-control="pressable"
        aria-label={props.accessibilityLabel}
        aria-description={props.accessibilityHint}
        disabled={props.disabled === true}
        onClick={() => {
          if (!props.disabled) props.onPress?.();
        }}
      >
        {props.children}
      </button>
    );
  },
  View: (props: {
    readonly accessible?: boolean;
    readonly accessibilityLabel?: string;
    readonly accessibilityHint?: string | undefined;
    readonly accessibilityRole?: string;
    readonly children?: ReactNode;
  }) => (
    <div
      data-accessible={props.accessible ? "true" : undefined}
      role={props.accessibilityRole}
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
    >
      {props.children}
    </div>
  ),
}));

vi.mock("@expo/ui/jetpack-compose", () => {
  const Stub = ({ children }: { readonly children?: ReactNode }) => (
    <span data-compose="icon-button">{children}</span>
  );
  return {
    FilledIconButton: Stub,
    FilledTonalIconButton: Stub,
    IconButton: Stub,
  };
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({ size: () => ({}) }));
vi.mock("./NativeThemeHost.android", () => ({
  NativeThemeHost: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./useControlTheme", () => ({
  useControlTheme: () => ({
    colors: {
      "--color-primary": "#00f",
      "--color-danger": "#f00",
      "--color-secondary": "#888",
      "--color-subtle-strong": "#444",
    },
  }),
}));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./AppText", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./Button", () => ({
  Button: (props: {
    readonly label: string;
    readonly accessibilityHint?: string;
    readonly disabled?: boolean;
  }) => (
    <button
      type="button"
      data-control="button"
      aria-description={props.accessibilityHint}
      disabled={props.disabled === true}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("./IconButton", () => ({
  IconButton: (props: {
    readonly accessibilityLabel: string;
    readonly accessibilityHint?: string | undefined;
    readonly disabled?: boolean;
  }) => (
    <button
      type="button"
      data-control="icon-button"
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      disabled={props.disabled === true}
    />
  ),
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, smallIconSize: 16, iconSize: 20, buttonSize: 48 }),
}));

import { ControlPill } from "./ControlPill";
import { IconButton as AndroidIconButton } from "./IconButton.android";

describe("ControlPill accessibilityHint wiring", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.platformOs = testPlatform;
    mocks.lastPressableProps = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders the same element type with and without accessibilityHint (Android IconButton under Android build)", () => {
    const expectedControl = testPlatform === "android" ? "icon-button" : "pressable";
    act(() => {
      root.render(
        <ControlPill
          accessibilityLabel="Stop"
          icon="stop.fill"
          variant="danger"
          onPress={() => {}}
        />,
      );
    });
    const withoutHint = container.querySelector<HTMLButtonElement>("button");
    expect(withoutHint?.dataset.control).toBe(expectedControl);
    expect(withoutHint?.getAttribute("aria-description")).toBeNull();
    expect(withoutHint?.disabled).toBe(false);

    act(() => {
      root.render(
        <ControlPill
          accessibilityLabel="Stop"
          accessibilityHint="Stopping..."
          icon="stop.fill"
          variant="danger"
          disabled
          onPress={() => {}}
        />,
      );
    });
    const withHint = container.querySelector<HTMLButtonElement>("button");
    expect(withHint?.dataset.control).toBe(expectedControl);
    expect(withHint?.getAttribute("aria-description")).toBe("Stopping...");
    expect(withHint?.disabled).toBe(true);
  });

  it("forwards accessibilityHint without adding redundant accessibilityState on the Pressable branch", () => {
    act(() => {
      root.render(
        <ControlPill
          accessibilityLabel="Stop"
          accessibilityHint="Stopping..."
          icon="stop.fill"
          variant="danger"
          className="h-9 w-9"
          disabled
          onPress={() => {}}
        />,
      );
    });
    const pressable = container.querySelector<HTMLButtonElement>('[data-control="pressable"]');
    expect(pressable).not.toBeNull();
    expect(pressable?.disabled).toBe(true);
    expect(pressable?.getAttribute("aria-description")).toBe("Stopping...");
    expect(mocks.lastPressableProps?.accessibilityState).toBeUndefined();
  });

  it("forwards accessibilityHint in Android IconButton onto its accessible host View", () => {
    act(() => {
      root.render(
        <AndroidIconButton
          accessibilityLabel="Stop"
          accessibilityHint="Stopping..."
          icon="stop.fill"
          variant="danger"
          disabled
          onPress={() => {}}
        />,
      );
    });
    const host = container.querySelector<HTMLDivElement>('[data-accessible="true"]');
    expect(host).not.toBeNull();
    expect(host?.getAttribute("aria-label")).toBe("Stop");
    expect(host?.getAttribute("aria-description")).toBe("Stopping...");
  });
});
