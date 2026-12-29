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
import { personalHosts } from "../../connection/personalHosts";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { PersonalEnvironmentManagement } from "./PersonalEnvironmentManagement";

vi.mock("../../connection/personalHosts", async () => {
  const { Atom: atoms } = await import("effect/reactivity");
  return {
    personalHosts: {
      management: atoms.make([]).pipe(atoms.keepAlive),
      enrollDrafts: vi.fn(),
      removePersonalHost: vi.fn(),
      checkEnrollment: vi.fn(),
    },
  };
});

const row = (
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
const reviewed = {
  mode: "host",
  accountId: "owner",
  relayOrigin: "https://relay.example.test",
  environmentId: EnvironmentId.make("lab"),
  enrollmentId: "enrollment-lab",
  revision: 2,
  relayIssuer: "https://relay.example.test",
} satisfies PersonalHostRemoval;
const unreachable = new PersonalHostError({ reason: "unreachable" });

type Rows = ReadonlyArray<PersonalHostManagementRow>;
const show = (rows: Rows) =>
  appAtomRegistry.set(personalHosts.management as unknown as Atom.Writable<Rows, Rows>, rows);

async function setup(rows: Rows) {
  vi.clearAllMocks();
  show(rows);
  return await render(
    <AppAtomRegistryProvider>
      <PersonalEnvironmentManagement />
    </AppAtomRegistryProvider>,
  );
}

it("enrolls several environments at once and keeps the ones that failed open", async () => {
  await using screen = await setup([row("lab"), row("den")]);
  vi.mocked(personalHosts.enrollDrafts)
    .mockImplementationOnce(async (_registry, drafts) =>
      drafts
        .filter(({ name }) => name === "den")
        .map((draft) => ({ ...draft, error: unreachable })),
    )
    .mockResolvedValueOnce([]);
  await screen.getByRole("button", { name: "Enroll all eligible (2)" }).click();
  const dialog = screen.getByRole("dialog");
  await dialog.getByRole("group", { name: "lab" }).getByLabelText("Name").fill("Lab 2");
  await dialog.getByRole("button", { name: "Enroll (2)" }).click();
  expect(vi.mocked(personalHosts.enrollDrafts).mock.calls[0]![1]).toMatchObject([
    { environmentId: "lab", label: "Lab 2", addresses: "https://lab.example.test" },
    { environmentId: "den", label: "den" },
  ]);
  await expect
    .element(dialog.getByText("Cannot reach the environment from this device."))
    .toBeVisible();
  expect(dialog.getByRole("group", { name: "lab" }).query()).toBeNull();
  await dialog.getByRole("button", { name: "Enroll (1)" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
});

it("explains what stays signed in before leaving the account without the environment", async () => {
  await using screen = await setup([row("lab", reviewed)]);
  vi.mocked(personalHosts.removePersonalHost).mockResolvedValue(unreachable);
  const removeFromBoth = async () => {
    await screen.getByRole("button", { name: "Remove lab", exact: true }).click();
    await screen.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  };
  await removeFromBoth();
  await expect
    .element(screen.getByRole("button", { name: "Remove lab from account only" }))
    .toBeVisible();
  await removeFromBoth();
  await screen.getByRole("button", { name: "Remove lab from account only" }).click();
  const confirm = screen.getByRole("alertdialog");
  await expect
    .element(
      confirm.getByText("Devices already signed in to it keep their access", { exact: false }),
    )
    .toBeVisible();
  await confirm.getByRole("button", { name: "Remove from account only" }).click();
  await vi.waitFor(() =>
    expect(
      vi.mocked(personalHosts.removePersonalHost).mock.calls.map(([, removal]) => removal),
    ).toEqual([reviewed, reviewed, { ...reviewed, mode: "account-only" }]),
  );
});

it("asks again when what a confirmation removes changes while it is open", async () => {
  await using screen = await setup([row("lab", { ...reviewed, mode: "account-only" })]);
  await screen.getByRole("button", { name: "Remove lab from account only" }).click();
  await expect.element(screen.getByRole("alertdialog")).toBeVisible();
  show([row("lab", reviewed)]);
  await expect.element(screen.getByRole("alertdialog")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Remove lab", exact: true }))
    .toBeVisible();
  expect(personalHosts.removePersonalHost).not.toHaveBeenCalled();
});

it("does not show a removal's error beside the enrollment that replaced it", async () => {
  await using screen = await setup([row("lab", reviewed)]);
  const replacement = { ...reviewed, enrollmentId: "enrollment-again", revision: 4 };
  const removeLab = async (error: PersonalHostError, next: PersonalHostRemoval) => {
    vi.mocked(personalHosts.removePersonalHost).mockImplementationOnce(async () => {
      show([row("lab", next)]);
      return error;
    });
    await screen.getByRole("button", { name: "Remove lab", exact: true }).click();
    await screen.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    await expect.element(screen.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Remove lab", exact: true }))
      .toBeEnabled();
  };
  await removeLab(unreachable, reviewed);
  await expect
    .element(screen.getByText("Cannot reach the environment from this device."))
    .toBeVisible();
  show([row("lab", replacement)]);
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();

  await removeLab(new PersonalHostError({ reason: "enrollment-changed" }), reviewed);
  const notice = screen.getByRole("alert");
  await expect.element(notice.getByText("lab", { exact: true })).toBeVisible();
  await expect
    .element(notice.getByText("This environment changed on another device.", { exact: false }))
    .toBeVisible();
  expect(screen.getByRole("listitem").getByRole("alert").query()).toBeNull();
});

it("offers another check of an environment whose enrollment is unknown", async () => {
  await using screen = await setup([{ ...row("lab"), eligibility: "check-failed" }]);
  expect(screen.getByRole("button", { name: "Enroll", exact: false }).query()).toBeNull();
  await screen.getByRole("button", { name: "Check lab again" }).click();
  expect(vi.mocked(personalHosts.checkEnrollment).mock.calls[0]![1]).toBe("lab");
});
