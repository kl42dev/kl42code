import {
  act,
  createRef,
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import type { ScrollViewProps } from "react-native";
import { expect, it, vi } from "vite-plus/test";

const testPlatform: "ios" | "android" =
  process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";

const state = vi.hoisted(() => ({
  keyboardAwareProps: null as Record<string, unknown> | null,
  animatedScrollProps: null as Record<string, unknown> | null,
  keyboardAwareRef: null as { current: unknown } | null,
  rnScrollViewCalls: 0,
  keyboardAwareCalls: 0,
}));

vi.mock("react-native", () => ({
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Modal: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => {
    state.rnScrollViewCalls += 1;
    return <div data-rn-scroll>{children}</div>;
  },
}));

vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  KeyboardAwareScrollView: (
    props: Record<string, unknown> & {
      readonly children?: ReactNode;
      readonly ScrollViewComponent?: ComponentType<Record<string, unknown>>;
    },
  ) => {
    state.keyboardAwareCalls += 1;
    state.keyboardAwareProps = props;
    const CustomScroll = props.ScrollViewComponent;
    return (
      <div data-keyboard-aware>
        {CustomScroll ? (
          <CustomScroll
            ref={state.keyboardAwareRef}
            testID="forwarded-scroll"
            {...(props as ScrollViewProps)}
          >
            {props.children}
          </CustomScroll>
        ) : (
          props.children
        )}
      </div>
    );
  },
}));

vi.mock("react-native-reanimated", () => {
  const AnimatedScrollView = forwardRef<
    { readonly node: string },
    { readonly children?: ReactNode; readonly testID?: string }
  >(function AnimatedScrollView(props, ref) {
    useImperativeHandle(ref, () => ({ node: "animated-scroll-view" }), []);
    useEffect(() => {
      state.animatedScrollProps = props;
    });
    return <div data-animated-scroll>{props.children}</div>;
  });
  return { default: { ScrollView: AnimatedScrollView } };
});

vi.mock("../../../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => (
    <div data-marker>{children}</div>
  ),
  NativeScrollView: ({
    ScrollViewComponent,
    children,
    ...rest
  }: {
    ScrollViewComponent?: ComponentType<Record<string, unknown>>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const Inner = ScrollViewComponent;
    const content = Inner ? (
      <Inner {...rest}>{children}</Inner>
    ) : (
      <div data-rn-scroll>{children}</div>
    );
    return testPlatform === "ios" ? <div data-marker>{content}</div> : content;
  },
}));

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SafeAreaView: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => <input />,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("../../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title }: { title: string }) => <header>{title}</header>,
}));

import {
  ScreenScrollViewBottomInset,
  ScreenScrollViewSurface,
} from "../../../components/ui/ScreenScrollView";
import { WsConnectFormScrollView } from "./WsConnectSettingsParts";

function setup() {
  state.keyboardAwareProps = null;
  state.animatedScrollProps = null;
  state.keyboardAwareRef = createRef();
  state.rnScrollViewCalls = 0;
  state.keyboardAwareCalls = 0;
  const host = document.createElement("div");
  const root = createRoot(host);
  const runtime = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean | undefined;
  };
  const previous = runtime.IS_REACT_ACT_ENVIRONMENT;
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    host,
    ref: state.keyboardAwareRef,
    render: (element: ReactNode) => act(async () => root.render(element)),
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      runtime.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("places NativeScrollViewMarker inside KeyboardAwareScrollView on iOS and keeps Android unwrapped", async () => {
  await using screen = setup();
  await screen.render(
    <ScreenScrollViewSurface value="bg-surface">
      <ScreenScrollViewBottomInset value={24}>
        <WsConnectFormScrollView
          className="flex-1"
          contentInset={{ top: 4, bottom: 10 }}
          contentContainerStyle={{ paddingTop: 8 }}
        >
          <span>Form body</span>
        </WsConnectFormScrollView>
      </ScreenScrollViewBottomInset>
    </ScreenScrollViewSurface>,
  );

  const keyboardAware = screen.host.querySelector("[data-keyboard-aware]");
  expect(keyboardAware).not.toBeNull();
  expect(keyboardAware?.closest("[data-marker]")).toBeNull();
  expect(state.keyboardAwareProps?.bottomOffset).toBe(80);
  expect(state.keyboardAwareProps?.keyboardShouldPersistTaps).toBe("handled");

  if (testPlatform === "ios") {
    const marker = keyboardAware?.querySelector("[data-marker]");
    expect(marker).not.toBeNull();
    expect(marker?.children).toHaveLength(1);
    expect(marker?.firstElementChild?.hasAttribute("data-animated-scroll")).toBe(true);
    expect(state.keyboardAwareProps?.className).toBe("bg-surface flex-1");
    expect(state.keyboardAwareProps?.contentInset).toEqual({ top: 4, bottom: 34 });
    expect(state.keyboardAwareProps?.keyboardDismissMode).toBe("interactive");
    expect(state.animatedScrollProps?.testID).toBe("forwarded-scroll");
    expect(screen.ref.current).toEqual({ node: "animated-scroll-view" });
  } else {
    expect(state.keyboardAwareProps?.ScrollViewComponent).toBeUndefined();
    expect(screen.host.querySelector("[data-marker]")).toBeNull();
    expect(state.keyboardAwareProps?.className).toBe("flex-1");
    expect(state.keyboardAwareProps?.contentInset).toEqual({ top: 4, bottom: 10 });
    expect(state.keyboardAwareProps?.keyboardDismissMode).toBe("on-drag");
    expect(state.keyboardAwareProps?.contentContainerStyle).toEqual([
      { paddingTop: 8 },
      { width: "100%", maxWidth: 720, alignSelf: "center" },
    ]);
  }
});

it("uses ScreenScrollView instead of KeyboardAwareScrollView when fixedFooter is true", async () => {
  await using screen = setup();
  await screen.render(
    <WsConnectFormScrollView fixedFooter>
      <span>Fixed footer body</span>
    </WsConnectFormScrollView>,
  );

  expect(state.keyboardAwareCalls).toBe(0);
  expect(screen.host.querySelector("[data-keyboard-aware]")).toBeNull();
  if (testPlatform === "ios") {
    const marker = screen.host.querySelector("[data-marker]");
    expect(marker).not.toBeNull();
    expect(marker?.firstElementChild?.hasAttribute("data-rn-scroll")).toBe(true);
  } else {
    expect(screen.host.querySelector("[data-marker]")).toBeNull();
    expect(screen.host.querySelector("[data-rn-scroll]")).not.toBeNull();
  }
});
