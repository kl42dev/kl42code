import {
  PersonalHostError,
  type PersonalHostManagementRow,
  type PersonalHostRemoval,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import { EnvironmentId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { requestConfirmDialog } from "../../confirmDialog";
import { personalHosts } from "../../connection/personalHosts";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { EnvironmentPresentation } from "../../state/environments";
import { ConnectAccountSwitch } from "./ConnectAccountSwitch";

vi.mock("../../cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cloud/publicConfig")>()),
  isWsConnectAvailable: () => true,
}));
vi.mock("../../confirmDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../confirmDialog")>()),
  requestConfirmDialog: vi.fn(async () => true),
}));
vi.mock("../../connection/personalHosts", async () => {
  const { Atom: atoms } = await import("effect/reactivity");
  return {
    personalHosts: {
      management: atoms.make([]).pipe(atoms.keepAlive),
      enroll: vi.fn(),
      removePersonalHost: vi.fn(),
    },
  };
});

const environmentId = EnvironmentId.make("lab");
const reviewed = {
  mode: "host",
  accountId: "owner",
  relayOrigin: "https://relay.example.test",
  environmentId,
  enrollmentId: "enrollment-lab",
  revision: 2,
  relayIssuer: "https://relay.example.test",
} satisfies PersonalHostRemoval;
const unreachable = new PersonalHostError({ reason: "unreachable" });

async function setup(removal: PersonalHostRemoval | null) {
  vi.clearAllMocks();
  type Rows = ReadonlyArray<PersonalHostManagementRow>;
  appAtomRegistry.set(personalHosts.management as unknown as Atom.Writable<Rows, Rows>, [
    {
      environmentId,
      label: "lab",
      eligibility: "eligible",
      record: removal && ({ environmentId } as unknown as NonNullable<Rows[number]["record"]>),
      removal,
      suggested: { label: "lab", origins: ["https://lab.example.test"] },
    },
  ]);
  const environment = {
    environmentId,
    entry: { target: { _tag: "BearerConnectionTarget" } },
  } as unknown as EnvironmentPresentation;
  return await render(
    <AppAtomRegistryProvider>
      <ConnectAccountSwitch environment={environment} />
    </AppAtomRegistryProvider>,
  );
}

it("reviews the name and addresses before keeping an environment, and stays open on failure", async () => {
  await using screen = await setup(null);
  vi.mocked(personalHosts.enroll).mockResolvedValueOnce(unreachable).mockResolvedValueOnce(null);
  await screen.getByRole("switch").click();
  expect(personalHosts.enroll).not.toHaveBeenCalled();
  const dialog = screen.getByRole("dialog");
  await dialog.getByLabelText("Name").fill("Lab 2");
  await dialog.getByRole("button", { name: "Save" }).click();
  expect(vi.mocked(personalHosts.enroll).mock.calls[0]![1]).toEqual({
    environmentId: "lab",
    label: "Lab 2",
    addresses: "https://lab.example.test",
  });
  await expect
    .element(dialog.getByText("Cannot reach the environment from this device."))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
});

it("explains what stays signed in before leaving the account without the environment", async () => {
  await using screen = await setup(reviewed);
  vi.mocked(personalHosts.removePersonalHost).mockResolvedValue(unreachable);
  await screen.getByRole("switch").click();
  await screen.getByRole("button", { name: "Remove from account only" }).click();
  await vi.waitFor(() =>
    expect(
      vi.mocked(personalHosts.removePersonalHost).mock.calls.map(([, removal]) => removal),
    ).toEqual([reviewed, { ...reviewed, mode: "account-only" }]),
  );
  expect(vi.mocked(requestConfirmDialog).mock.calls[1]![0]).toContain(
    "Devices already signed in to it keep their access",
  );
});
