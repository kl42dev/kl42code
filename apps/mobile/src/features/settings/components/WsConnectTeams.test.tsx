import {
  createWsConnectSessionController,
  wsConnectSettingsSessionAtom,
} from "@t3tools/client-runtime/relay";
import { AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
    Platform: { OS: "ios" },
    Pressable: ({
      accessibilityLabel,
      accessibilityRole,
      accessibilityState,
      disabled,
      onPress,
      children,
    }: {
      accessibilityLabel: string;
      accessibilityRole: "radio";
      accessibilityState: { checked: boolean };
      disabled: boolean;
      onPress: () => void;
      children: ReactNode;
    }) => (
      <button
        role={accessibilityRole}
        aria-label={accessibilityLabel}
        aria-checked={accessibilityState.checked}
        disabled={disabled}
        onClick={onPress}
      >
        {children}
      </button>
    ),
    View: Container,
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
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/NavigationRow", () => ({ NavigationRow: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({ accessibilityLabel }: { accessibilityLabel: string }) => (
    <input aria-label={accessibilityLabel} />
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    loading,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled || loading} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useScreenScrollViewProps: <T,>(props: T) => props,
}));
vi.mock("../../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title }: { title: string }) => <header>{title}</header>,
}));
vi.mock("./WsConnectAudit", () => ({ WsConnectAudit: () => null }));

import { WsConnectTeams } from "./WsConnectTeams";

it("exposes a closed account as a disabled choice with an accessible reason", async () => {
  const team = {
    id: "401b2509-bfdf-4a10-9634-3e897bc324f1",
    name: "Research",
    archivedAt: null,
    legacyDefault: false,
    role: "admin",
  };
  const account = {
    userId: "ea8d515d-64ae-42f9-9033-7d0c8cb34b31",
    username: "rowan",
    role: "member",
  };
  const registry = AtomRegistry.make();
  const controller = createWsConnectSessionController({
    origin: "https://relay.example.test",
    registry,
    fetch: async (input) => {
      switch (new URL(String(input)).pathname) {
        case "/v1/ws-connect/capabilities":
          return Response.json({ teamsV1: true, teamMemberAddOnlyV1: true, teamAccountsV1: true });
        case "/v1/ws-connect/auth/login":
          return Response.json({
            account,
            expiresAt: "2099-09-15T00:00:00.000Z",
            accessToken: "T".repeat(43),
          });
        case "/v1/ws-connect/teams":
          return Response.json({ teams: [team] });
        case `/v1/ws-connect/teams/${team.id}/members`:
          return Response.json({ members: [{ ...account, role: "admin", enabled: true }] });
        case `/v1/ws-connect/teams/${team.id}/accounts`:
          return Response.json({
            accounts: [
              {
                userId: "01dd9abf-57e0-4e77-aef8-77cceda7ccb6",
                username: "departed",
                displayName: "Former Colleague",
                status: "closed",
              },
              {
                userId: "5ab185c5-65ed-4b2e-af0f-827603e0703d",
                username: "rory",
                status: "enabled",
              },
              ...Array.from({ length: 998 }, (_, index) => ({
                userId: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
                username: `staff-${index}`,
                status: "enabled",
              })),
            ],
          });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  await controller.discoverSettings();
  await controller.signIn({ username: account.username, password: "fixture" });
  const domain = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = domain.IS_REACT_ACT_ENVIRONMENT;
  domain.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  const root = createRoot(host);
  await using _root = {
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      domain.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
  const findButton = (container: ParentNode, label: string) =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === label)!;
  await act(async () => {
    root.render(
      <WsConnectTeams
        settings={registry.get(wsConnectSettingsSessionAtom)!}
        userId={account.userId}
        installationAdmin={false}
        addMembersAvailable
        teamAccountsAvailable
        auditAvailable={false}
      />,
    );
  });
  for (const action of ["Manage roster", "Load roster", "Add member"]) {
    await act(async () => findButton(host, action).click());
  }
  const dialog = host.querySelector('[role="dialog"]')!;
  const radios = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  expect(radios).toHaveLength(20);
  await act(async () => findButton(dialog, "Load more").click());
  expect(dialog.querySelectorAll('[role="radio"]')).toHaveLength(40);
  const closed = radios.find((button) => button.getAttribute("aria-label")?.includes("departed"));
  expect(closed).toBeDefined();
  expect(closed?.getAttribute("aria-label")).toMatch(/Former Colleague.*Closed.*departed/u);
  expect(closed?.disabled).toBe(true);
  expect(closed?.getAttribute("aria-checked")).toBe("false");
  await act(async () => closed!.click());
  const confirm = findButton(dialog, "Add member");
  expect(confirm.disabled).toBe(true);

  const available = radios.find((button) => button.getAttribute("aria-label") === "rory")!;
  await act(async () => available.click());
  expect(available.getAttribute("aria-checked")).toBe("true");
  expect(confirm.disabled).toBe(false);
});
