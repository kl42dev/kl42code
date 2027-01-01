import { RegistryContext } from "@effect/atom-react";
import {
  wsConnectAccountAtom,
  wsConnectAddressAtom,
  type WsConnectAccountState,
} from "@t3tools/client-runtime/relay";
import type { ConnectEnvironmentsView } from "@t3tools/client-runtime/relay/connect-environments";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("../settings/settings-navigation", () => ({
  openSettings: ({ navigate }: { navigate: (screen: string) => void }, screen: string) =>
    navigate(screen),
}));
vi.mock("../cloud/publicConfig", () => ({ isWsConnectAvailable: () => true }));
vi.mock("../cloud/wsConnect", () => ({ wsConnectController: {} }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}));
vi.mock("../../components/ui/SelectionRow", () => ({
  SelectionRow: ({
    title,
    selected,
    onPress,
  }: {
    title: string;
    selected: boolean;
    onPress: () => void;
  }) => (
    <button aria-pressed={selected} onClick={onPress}>
      {title}
    </button>
  ),
}));
const button = vi.hoisted(
  () =>
    ({ label, disabled, onPress }: { label: string; disabled?: boolean; onPress: () => void }) => (
      <button disabled={disabled} onClick={onPress}>
        {label}
      </button>
    ),
);
vi.mock("../../components/ui/Button", () => ({ Button: button }));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: button }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: button }));
vi.mock("../../connection/personalHosts", async () => {
  const { Atom: atoms } = await import("effect/reactivity");
  return {
    connectEnvironments: {
      view: atoms.make(null).pipe(atoms.keepAlive),
      refresh: vi.fn(),
      toggle: vi.fn(),
      add: vi.fn(async () => []),
    },
    personalHosts: {},
  };
});

import { connectEnvironments } from "../../connection/personalHosts";
import { ConnectEnvironmentList } from "./ConnectEnvironmentList";
import { WsConnectOnboardingButton } from "./WsConnectOnboardingButton";

const offer = (name: string, teams: ReadonlyArray<string>, ready: boolean, chosen: boolean) => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  address: `https://${name}.example.test`,
  teams,
  own: null,
  ready,
  chosen,
});

async function setup(content: ReactNode) {
  vi.clearAllMocks();
  const runtime = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
  const previous = runtime.IS_REACT_ACT_ENVIRONMENT;
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  registry.set(wsConnectAddressAtom, {} as never);
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<RegistryContext value={registry}>{content}</RegistryContext>));
  return {
    host,
    registry,
    account: (change: Partial<WsConnectAccountState>) =>
      act(async () =>
        registry.set(wsConnectAccountAtom, { ...registry.get(wsConnectAccountAtom), ...change }),
      ),
    async press(label: string) {
      const target = [...host.querySelectorAll("button")].find(
        (entry) => entry.textContent === label,
      );
      if (!target) throw new Error(`Missing button: ${label}`);
      await act(async () => target.click());
    },
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      registry.dispose();
      runtime.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("leads a signed-out device to the account and then adds only what stays chosen", async () => {
  const onAdded = vi.fn();
  await using screen = await setup(<ConnectEnvironmentList onAdded={onAdded} />);
  await screen.press("Sign in to Connect");
  expect(mocks.navigate).toHaveBeenCalledWith("SettingsWsConnect");

  await act(async () =>
    screen.registry.set(
      connectEnvironments.view as Atom.Writable<ConnectEnvironmentsView, ConnectEnvironmentsView>,
      {
        status: "ready",
        checking: false,
        adding: false,
        error: null,
        sharesUnsupported: false,
        rows: [
          offer("studio", [], true, true),
          offer("lab", ["Alpha"], true, false),
          offer("air", [], false, false),
        ],
      },
    ),
  );
  await screen.press("lab");
  expect(connectEnvironments.toggle).toHaveBeenCalledExactlyOnceWith(screen.registry, "lab");
  await screen.press("Add (1)");
  expect(connectEnvironments.add).toHaveBeenCalledExactlyOnceWith(screen.registry);
  expect(onAdded).toHaveBeenCalledOnce();
});

it("does not ask a returning person to sign in while the session is checked", async () => {
  await using screen = await setup(
    <>
      <WsConnectOnboardingButton />
      <ConnectEnvironmentList />
    </>,
  );
  for (const restoreStatus of ["loading", "checking"] as const) {
    await screen.account({ restoreStatus });
    expect(screen.host.textContent).not.toContain("Sign in");
  }
  await screen.account({ account: { userId: "owner" } as WsConnectAccountState["account"] });
  await screen.press("Connect my environments");
  expect(mocks.navigate).toHaveBeenCalledWith("SettingsEnvironments");
});
