import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import * as Clipboard from "expo-clipboard";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  state: "active" as AppStateStatus,
  listeners: new Set<(state: AppStateStatus) => void>(),
}));

vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AppState: {
      get currentState() {
        return native.state;
      },
      addEventListener: (_event: string, listener: (state: AppStateStatus) => void) => {
        native.listeners.add(listener);
        return { remove: () => native.listeners.delete(listener) };
      },
    },
    View: Container,
    Modal: ({
      children,
      onRequestClose,
      onDismiss,
    }: {
      children?: ReactNode;
      onRequestClose: () => void;
      onDismiss?: () => void;
    }) => (
      <div>
        {children}
        <button onClick={onRequestClose}>Dismiss sheet</button>
        <button onClick={onDismiss}>Sheet dismissed</button>
      </div>
    ),
    Platform: { OS: "ios" },
  };
});
vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: { ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
}));
vi.mock("../../../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SafeAreaView: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({
    children,
    role,
    accessibilityRole,
    className,
  }: {
    children?: ReactNode;
    role?: string;
    accessibilityRole?: string;
    className?: string;
  }) => (
    <span role={role ?? accessibilityRole} className={className}>
      {children}
    </span>
  ),
  AppTextInput: ({
    accessibilityLabel,
    spellCheck,
    secureTextEntry,
    textContentType,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    spellCheck?: boolean;
    secureTextEntry?: boolean;
    textContentType?: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      type={secureTextEntry ? "password" : "text"}
      spellCheck={spellCheck}
      data-content-type={textContentType}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      readOnly
    />
  ),
}));
vi.mock("../../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useScreenScrollViewProps: <T,>(props: T) => props,
}));
vi.mock("../../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title, onClose }: { title: string; onClose: () => void }) => (
    <header>
      {title}
      <button onClick={onClose}>Close</button>
    </header>
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    loading,
    accessibilityHint,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    loading?: boolean;
    accessibilityHint?: string;
  }) => (
    <button disabled={disabled || loading} aria-description={accessibilityHint} onClick={onPress}>
      {label}
    </button>
  ),
}));

import { WsConnectAccounts } from "./WsConnectAccounts";
import { WsConnectActivation } from "./WsConnectActivation";

const admin = {
  userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
  username: "admin",
  role: "admin",
  enabled: true,
};
const expiresAt = "2099-09-15T00:00:00.000Z";

function setup() {
  native.state = "active";
  native.listeners.clear();
  vi.mocked(Clipboard.setStringAsync).mockClear();
  const host = document.createElement("div");
  const root = createRoot(host);
  const runtime = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean | undefined;
  };
  const previous = runtime.IS_REACT_ACT_ENVIRONMENT;
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((entry) => entry.textContent === label);
  const input = (label: string) =>
    host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  return {
    host,
    button,
    input,
    render: (component: ReactNode) => act(async () => root.render(component)),
    async click(label: string) {
      const target = button(label);
      if (!target) throw new Error(`Missing button: ${label}`);
      await act(async () => target.click());
    },
    async fill(label: string, value: string) {
      const target = input(label);
      if (!target) throw new Error(`Missing input: ${label}`);
      await act(async () => {
        target.value = value;
        target.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    async appState(state: AppStateStatus) {
      await act(async () => {
        native.state = state;
        for (const notify of native.listeners) notify(state);
      });
    },
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      runtime.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("covers an issued code offscreen and clears it on close without copying it automatically", async () => {
  const code = "C".repeat(43);
  const invitation = {
    invitationId: "71da8f62-7c3e-47e4-8ef2-37a37dbc7f48",
    userId: "e42a5bf7-f6ad-4f7a-b1f0-7af4d712bc7b",
    username: "sam",
    purpose: "activate",
    expiresAt,
    redeemedAt: null,
    ticketExpiresAt: null,
  };
  const settings = await accountSettings([admin], (path, init) => {
    if (path.endsWith("/invitations") && init?.method === "POST") {
      return Response.json({ invitation, code }, { status: 201 });
    }
    return Response.json({ pendingUsers: [], invitations: [] });
  });
  await using screen = setup();
  await screen.render(<WsConnectAccounts settings={settings} />);
  await screen.click("Invite someone");
  await screen.fill("Username", "sam");
  await screen.click("Issue code");
  expect(screen.host.textContent?.includes(code)).toBe(true);
  await screen.appState("inactive");
  expect(screen.host.textContent?.includes(code)).toBe(false);
  expect(screen.host.textContent).toContain("Hidden while the app is inactive.");
  expect(screen.host.textContent).not.toContain("Copy code");
  await screen.appState("background");
  expect(screen.host.textContent?.includes(code)).toBe(false);
  await screen.appState("active");
  expect(screen.host.textContent?.includes(code)).toBe(true);
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
  await screen.click("Copy code");
  expect(Clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith(code);
  await screen.click("Done");
  await screen.click("Invite someone");
  expect(screen.host.textContent?.includes(code)).toBe(false);
});

async function accountSettings(
  users: readonly (typeof admin)[],
  handle: (path: string, init?: RequestInit) => Response = () =>
    Response.json({ pendingUsers: [], invitations: [] }),
) {
  const registry = AtomRegistry.make();
  const controller = createWsConnectSessionController({
    origin: "https://relay.example.test",
    registry,
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/capabilities")) return Response.json({ accountAdminV2: true });
      if (path.endsWith("/login")) {
        return Response.json({ account: admin, expiresAt, accessToken: "T".repeat(43) });
      }
      if (path.endsWith("/users")) return Response.json({ users });
      return handle(path, init);
    },
  });
  await controller.discoverSettings();
  await controller.signIn({ username: "admin", password: "fixture" });
  return registry.get(wsConnectSettingsSessionAtom)!;
}

it("gives a reason to assistive technology for each blocked installation role change", async () => {
  const settings = await accountSettings([
    admin,
    {
      userId: "9be433f8-7e02-4559-8d3e-2a92614318d4",
      username: "river",
      role: "member",
      enabled: false,
    },
  ]);
  await using screen = setup();
  await screen.render(<WsConnectAccounts settings={settings} />);
  await screen.click("Load accounts");
  const remove = screen.button("Remove administrator role");
  expect(remove?.disabled).toBe(true);
  expect(remove?.getAttribute("aria-description")).toMatch(
    /at least one enabled installation administrator/i,
  );
  const promote = screen.button("Make installation administrator");
  expect(promote?.disabled).toBe(true);
  expect(promote?.getAttribute("aria-description")).toMatch(/enable this account/i);
});

async function activationController(
  handle: (path: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const controller = createWsConnectSessionController({
    origin: "https://relay.example.test",
    registry: AtomRegistry.make(),
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/capabilities")
        ? Response.json({ accountAdminV2: true })
        : handle(path, init);
    },
  });
  await controller.discoverSettings();
  return controller;
}

it("covers the typed invitation and password without closing activation, then clears on dismissal", async () => {
  const controller = await activationController((path) =>
    path.endsWith("/activation/redeem")
      ? Response.json({ purpose: "activate", ticket: "T".repeat(43), expiresAt })
      : new Response(null, { status: 404 }),
  );
  await using screen = setup();
  await screen.render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="iOS app" />,
  );
  await screen.click("Use an invitation code");

  async function checkCover(label: string, fixtureValue: string) {
    await screen.fill(label, fixtureValue);
    await screen.appState("inactive");
    expect(screen.host.querySelector("input")).toBeNull();
    expect(screen.host.textContent).toContain("Hidden while the app is inactive.");
    await screen.appState("active");
    const input = screen.host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    expect(input?.value === fixtureValue).toBe(true);
  }

  await checkCover("Invitation code", "C".repeat(43));
  await screen.click("Continue");
  await checkCover("New password", "fixture-password");
  await screen.click("Dismiss sheet");
  await screen.click("Use an invitation code");
  expect(
    screen.host.querySelector<HTMLInputElement>('input[aria-label="Invitation code"]')?.value,
  ).toBe("");
  expect(screen.host.querySelector('input[aria-label="New password"]')).toBeNull();
});

it("shows the activation wait as a status and clears it when the wait ends", async () => {
  const controller = await activationController(() =>
    Response.json({ code: "rate_limited" }, { status: 429, headers: { "retry-after": "42" } }),
  );
  await using screen = setup();
  await screen.render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="iOS app" />,
  );
  vi.useFakeTimers();
  try {
    await screen.click("Use an invitation code");
    await screen.fill("Invitation code", "C".repeat(43));
    await screen.click("Continue");
    const status = screen.host.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Wait 42 seconds");
    expect(status?.classList.contains("text-foreground-muted")).toBe(true);
    expect(screen.host.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(42_000));
    expect(screen.host.querySelector('[role="status"]')).toBeNull();
    await screen.fill("Invitation code", "C".repeat(43));
    expect(
      [...screen.host.querySelectorAll("button")].find(
        (button) => button.textContent === "Continue",
      )?.disabled,
    ).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("clears activation when native dismissal finishes", async () => {
  const controller = await activationController(() => new Response(null, { status: 404 }));
  await using screen = setup();
  await screen.render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="iOS app" />,
  );
  await screen.click("Use an invitation code");
  await screen.fill("Invitation code", "C".repeat(43));
  await screen.click("Sheet dismissed");
  expect(screen.input("Invitation code") === null).toBe(true);
  await screen.click("Use an invitation code");
  expect(screen.input("Invitation code")?.value).toBe("");
});

it("keeps keyboard assistance off for the activation credential field", async () => {
  const controller = await activationController(() => new Response(null, { status: 404 }));
  await using screen = setup();
  await screen.render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="iOS app" />,
  );
  await screen.click("Use an invitation code");
  const input = screen.input("Invitation code");
  expect(input?.type).toBe("password");
  expect(input?.getAttribute("spellcheck")).toBe("false");
  expect(input?.getAttribute("data-content-type")).toBe("none");
});

it("clears the password step after an invalid activation ticket", async () => {
  const controller = await activationController((path) =>
    path.endsWith("/activation/redeem")
      ? Response.json({ purpose: "reset", ticket: "T".repeat(43), expiresAt })
      : Response.json({ code: "invalid_activation_ticket" }, { status: 401 }),
  );
  await using screen = setup();
  await screen.render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="iOS app" />,
  );
  await screen.click("Use an invitation code");
  await screen.fill("Invitation code", "C".repeat(43));
  await screen.click("Continue");
  await screen.fill("New password", "fixture-password");
  await screen.click("Save password and sign in");

  expect(screen.input("New password")).toBeNull();
  expect(screen.input("Invitation code")?.value).toBe("");
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toBe(
    "This code could not be used. Check it or ask your administrator for a new one.",
  );
});

it("aborts the invitation request when the activation sheet closes", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  const controller = await activationController((path, init) => {
    if (!path.endsWith("/activation/redeem") || !init?.signal)
      return new Response(null, { status: 404 });
    started.resolve(init.signal);
    return pending.promise;
  });
  await using screen = setup();
  await screen.render(
    <WsConnectActivation controller={controller} disabled={false} deviceLabel="iOS app" />,
  );
  await screen.click("Use an invitation code");
  await screen.fill("Invitation code", "C".repeat(43));
  await screen.click("Continue");
  const signal = await started.promise;
  await screen.click("Dismiss sheet");
  try {
    expect(signal.aborted).toBe(true);
  } finally {
    await act(async () => pending.resolve(new Response(null, { status: 499 })));
  }
});
