import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import * as Clipboard from "expo-clipboard";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View: Container,
    KeyboardAvoidingView: Container,
    Modal: Container,
    Platform: { OS: "ios" },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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

const admin = {
  userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
  username: "admin",
  role: "admin",
  enabled: true,
};
const expiresAt = "2099-09-15T00:00:00.000Z";

it("clears the issued code on sheet close without writing to the clipboard automatically", async () => {
  vi.mocked(Clipboard.setStringAsync).mockClear();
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
  const host = document.createElement("div");
  const root = createRoot(host);
  const runtime = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean | undefined;
  };
  const previous = runtime.IS_REACT_ACT_ENVIRONMENT;
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(
      (entry) => entry.textContent === label,
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<WsConnectAccounts settings={settings} />));
    await click("Invite someone");
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Username"]')!;
    await act(async () => {
      input.value = "sam";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Issue code");
    expect(host.textContent).toContain(code);
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
    await click("Copy code");
    expect(Clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith(code);
    await click("Done");
    expect(host.textContent).not.toContain(code);
    await click("Invite someone");
    expect(host.textContent).not.toContain(code);
  } finally {
    await act(async () => root.unmount());
    runtime.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
