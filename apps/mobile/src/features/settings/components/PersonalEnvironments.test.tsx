import { RegistryContext } from "@effect/atom-react";
import {
  wsConnectAccountAtom,
  wsConnectAddressAtom,
  type WsConnectAccountState,
} from "@t3tools/client-runtime/relay";
import {
  PersonalHostError,
  type PersonalHostDirectoryView,
  type PersonalHostManagementRow,
  type PersonalHostRemoval,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }));

vi.mock("react-native", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { View: Container };
});
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("../settings-navigation", () => ({
  openSettings: ({ navigate }: { navigate: (screen: string) => void }, screen: string) =>
    navigate(screen),
}));
vi.mock("../../cloud/publicConfig", () => ({ isWsConnectAvailable: () => true }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    loading,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled || loading} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/ListRow", () => ({
  ListRow: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("./SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}));
vi.mock("./WsConnectSettingsParts", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    WsConnectActions: Container,
    WsConnectRow: Container,
    WsConnectSection: Container,
    WsConnectSheet: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) => (
      <dialog open>
        {children}
        {footer}
      </dialog>
    ),
    WsConnectField: ({ label, value }: { label: string; value: string }) => (
      <textarea aria-label={label} value={value} readOnly />
    ),
    WsConnectConfirmButton: function ConfirmButton({
      label,
      description,
      disabled,
      onConfirm,
    }: {
      label: string;
      description: string;
      disabled: boolean;
      onConfirm: () => void;
    }) {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button disabled={disabled} onClick={() => setOpen(true)}>
            {label}
          </button>
          {open ? (
            <dialog open>
              {description}
              <button onClick={onConfirm}>{`Confirm: ${label}`}</button>
            </dialog>
          ) : null}
        </>
      );
    },
  };
});
vi.mock("../../../connection/personalHosts", async () => {
  const { Atom: atoms } = await import("effect/reactivity");
  return {
    personalHosts: {
      view: atoms.make(null).pipe(atoms.keepAlive),
      management: atoms.make([]).pipe(atoms.keepAlive),
      refresh: vi.fn(),
      connectAll: vi.fn(async () => []),
      connectOne: vi.fn(async () => null),
      enrollDrafts: vi.fn(async () => []),
      removePersonalHost: vi.fn(async () => null),
      checkEnrollment: vi.fn(),
    },
  };
});

import { personalHosts } from "../../../connection/personalHosts";
import { WsConnectOnboardingButton } from "../../connection/WsConnectOnboardingButton";
import { PersonalEnvironmentsPanel, PersonalRelayEnvironmentRows } from "./PersonalEnvironments";

const unreachable = new PersonalHostError({ reason: "unreachable" });

const reviewed = {
  mode: "host",
  accountId: "owner",
  relayOrigin: "https://relay.example.test",
  environmentId: EnvironmentId.make("lab"),
  enrollmentId: "enrollment-lab",
  revision: 2,
  relayIssuer: "https://relay.example.test",
} satisfies PersonalHostRemoval;

const directory: PersonalHostDirectoryView = {
  status: "ready",
  error: null,
  checking: false,
  connectable: 1,
  connecting: false,
  summary: null,
  rows: [
    {
      enrollmentId: "enrollment-studio",
      environmentId: EnvironmentId.make("studio"),
      label: "Studio",
      origins: ["https://studio.example.test"],
      origin: "https://studio.example.test",
      status: "reachable",
      connecting: false,
      signInAgain: false,
      error: null,
    },
    {
      enrollmentId: "enrollment-air",
      environmentId: EnvironmentId.make("air"),
      label: "Air",
      origins: ["https://air.example.test"],
      origin: null,
      status: "already-saved",
      connecting: false,
      signInAgain: false,
      error: null,
    },
  ],
};

const managed = (
  name: string,
  removal: PersonalHostRemoval | null = null,
): PersonalHostManagementRow => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  eligibility: "eligible",
  record:
    removal &&
    ({ environmentId: name } as unknown as NonNullable<PersonalHostManagementRow["record"]>),
  removal,
  suggested: { label: name, origins: [`https://${name}.example.test`] },
});

async function setup(content: ReactNode, view: PersonalHostDirectoryView | null) {
  vi.clearAllMocks();
  const runtime = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
  const previous = runtime.IS_REACT_ACT_ENVIRONMENT;
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const write = <A,>(atom: Atom.Atom<A>, value: A) =>
    registry.set(atom as Atom.Writable<A, A>, value);
  write(personalHosts.view, view);
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = () =>
    act(async () => root.render(<RegistryContext value={registry}>{content}</RegistryContext>));
  return {
    host,
    registry,
    write,
    show,
    async press(label: string) {
      const button = [...host.querySelectorAll("button")].find(
        (entry) => entry.textContent === label,
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      await act(async () => button.click());
    },
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      registry.dispose();
      runtime.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("leads a signed-out device to the account and connects everything once signed in", async () => {
  await using screen = await setup(<PersonalRelayEnvironmentRows />, null);
  const signedOut = screen.registry.get(wsConnectAccountAtom);
  screen.registry.set(wsConnectAddressAtom, {} as never);
  await screen.show();
  await screen.press("Sign in to WS Connect");
  expect(mocks.navigate).toHaveBeenCalledWith("SettingsWsConnect");

  await act(async () => {
    screen.registry.set(wsConnectAccountAtom, {
      ...signedOut,
      account: { userId: "owner" } as WsConnectAccountState["account"],
    });
    screen.write(personalHosts.view, directory);
  });
  expect(screen.host.textContent).not.toContain("Sign in to WS Connect");
  expect(screen.host.textContent).toContain("Already saved");
  expect(screen.host.querySelectorAll('[aria-label^="Connect to"]')).toHaveLength(1);
  await screen.press("Connect all (1)");
  expect(personalHosts.connectAll).toHaveBeenCalledExactlyOnceWith(screen.registry);
});

it.each([
  ["Home", <WsConnectOnboardingButton key="home" />],
  ["Environments", <PersonalRelayEnvironmentRows key="environments" />],
])(
  "does not ask a returning person on %s to sign in while the session is checked",
  async (_, content) => {
    await using screen = await setup(content, null);
    const signedOut = screen.registry.get(wsConnectAccountAtom);
    screen.registry.set(wsConnectAddressAtom, {} as never);
    const restore = (restoreStatus: WsConnectAccountState["restoreStatus"]) =>
      act(async () => screen.registry.set(wsConnectAccountAtom, { ...signedOut, restoreStatus }));
    await screen.show();
    for (const status of ["loading", "checking"] as const) {
      await restore(status);
      expect(screen.host.querySelector("button")?.textContent).toBe("Open WS Connect");
    }
    await screen.press("Open WS Connect");
    expect(mocks.navigate).toHaveBeenCalledWith("SettingsWsConnect");
    await restore("failed");
    expect(screen.host.querySelector("button")?.textContent).toBe("Sign in to WS Connect");
  },
);

it("keeps environments that could not be enrolled open for another try", async () => {
  await using screen = await setup(<PersonalEnvironmentsPanel />, directory);
  screen.write(personalHosts.management, [managed("lab"), managed("den")]);
  await screen.show();
  await screen.press("Manage my relay environments");
  vi.mocked(personalHosts.enrollDrafts).mockImplementationOnce(async (_registry, drafts) =>
    drafts
      .filter(({ name }) => name === "den")
      .map((draft) => ({
        ...draft,
        error: unreachable,
      })),
  );
  await screen.press("Enroll all eligible (2)");
  await screen.press("Enroll (2)");
  const sheet = () => screen.host.querySelector("dialog");
  expect(sheet()?.textContent).toContain("Cannot reach the environment from this device.");
  expect(sheet()?.textContent).not.toContain("lab");
  await screen.press("Enroll (1)");
  expect(sheet()).toBeNull();
});

it("offers another try and leaving the account after the environment did not answer", async () => {
  await using screen = await setup(<PersonalEnvironmentsPanel />, directory);
  screen.write(personalHosts.management, [managed("lab", reviewed)]);
  await screen.show();
  await screen.press("Manage my relay environments");
  vi.mocked(personalHosts.removePersonalHost).mockResolvedValue(unreachable);
  for (const label of ["Remove", "Remove", "Remove from account only"]) {
    await screen.press(label);
    await screen.press(`Confirm: ${label}`);
  }
  expect(
    vi.mocked(personalHosts.removePersonalHost).mock.calls.map(([, removal]) => removal.mode),
  ).toEqual(["host", "host", "account-only"]);
});

it.each([
  ["the enrollment", { enrollmentId: "enrollment-again" }],
  ["its revision", { revision: 4 }],
  ["the account", { accountId: "someone-else" }],
  ["what removing does", { mode: "account-only" }],
] as const)("closes an open confirmation when %s changes", async (_, change) => {
  await using screen = await setup(<PersonalEnvironmentsPanel />, directory);
  screen.write(personalHosts.management, [managed("lab", reviewed)]);
  await screen.show();
  await screen.press("Manage my relay environments");
  await screen.press("Remove");
  await act(async () => screen.write(personalHosts.management, [managed("lab", { ...reviewed })]));
  expect(screen.host.querySelector("dialog")).not.toBeNull();
  await act(async () =>
    screen.write(personalHosts.management, [managed("lab", { ...reviewed, ...change })]),
  );
  expect(screen.host.querySelector("dialog")).toBeNull();
  expect(personalHosts.removePersonalHost).not.toHaveBeenCalled();
});

it("does not show a removal's error beside the enrollment that replaced it", async () => {
  await using screen = await setup(<PersonalEnvironmentsPanel />, directory);
  const replacement = { ...reviewed, enrollmentId: "enrollment-again", revision: 4 };
  const show = (removal: PersonalHostRemoval) =>
    act(async () => screen.write(personalHosts.management, [managed("lab", removal)]));
  await show(reviewed);
  await screen.show();
  await screen.press("Manage my relay environments");
  const removeAfter = async (reason: PersonalHostError["reason"]) => {
    vi.mocked(personalHosts.removePersonalHost).mockResolvedValueOnce(
      new PersonalHostError({ reason }),
    );
    await screen.press("Remove");
    await screen.press("Confirm: Remove");
  };
  const unreachableText = "Cannot reach the environment from this device.";
  await removeAfter("unreachable");
  expect(screen.host.textContent).toContain(unreachableText);
  await show(replacement);
  expect(screen.host.textContent).not.toContain(unreachableText);

  await removeAfter("enrollment-changed");
  await show(reviewed);
  expect(screen.host.textContent).toContain("This environment changed on another device.");
});

it("offers another check of an environment whose enrollment is unknown", async () => {
  await using screen = await setup(<PersonalEnvironmentsPanel />, directory);
  screen.write(personalHosts.management, [{ ...managed("lab"), eligibility: "check-failed" }]);
  await screen.show();
  await screen.press("Manage my relay environments");
  expect(screen.host.textContent).not.toContain("Enroll all eligible");
  await screen.press("Check again");
  expect(personalHosts.checkEnrollment).toHaveBeenCalledWith(screen.registry, "lab");
});
