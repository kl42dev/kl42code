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
    KeyboardAvoidingView: Container,
    Modal: ({ children, onRequestClose }: { children?: ReactNode; onRequestClose: () => void }) => (
      <div>
        {children}
        <button onClick={onRequestClose}>Dismiss sheet</button>
      </div>
    ),
    Platform: { OS: "ios" },
  };
});
vi.mock("react-native-safe-area-context", () => ({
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
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      readOnly
    />
  ),
}));
vi.mock("../../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    loading?: boolean;
  }) => (
    <button disabled={disabled || loading} onClick={onPress}>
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
  return {
    host,
    render: (component: ReactNode) => act(async () => root.render(component)),
    async click(label: string) {
      const button = [...host.querySelectorAll("button")].find(
        (entry) => entry.textContent === label,
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      await act(async () => button.click());
    },
    async fill(label: string, value: string) {
      const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
      if (!input) throw new Error(`Missing input: ${label}`);
      await act(async () => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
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
  const registry = AtomRegistry.make();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/capabilities")) return Response.json({ accountAdminV2: true });
    if (path.endsWith("/login"))
      return Response.json({ account: admin, expiresAt, accessToken: "T".repeat(43) });
    if (path.endsWith("/users")) return Response.json({ users: [admin] });
    if (path.endsWith("/invitations") && init?.method === "POST") {
      return Response.json({ invitation, code }, { status: 201 });
    }
    return Response.json({ pendingUsers: [], invitations: [] });
  };
  const controller = createWsConnectSessionController({
    origin: "https://relay.example.test",
    registry,
    fetch,
  });
  await controller.discoverSettings();
  await controller.signIn({ username: "admin", password: "test-password" });
  const settings = registry.get(wsConnectSettingsSessionAtom)!;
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
