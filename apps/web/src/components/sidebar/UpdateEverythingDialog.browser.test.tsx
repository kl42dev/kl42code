import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { RunningWorkItem } from "~/state/runningWork";
import type { ServerUpdateAvailability } from "~/state/serverUpdateAvailability";
import { act, render } from "../../../test/render";
import type { ServerUpdateTarget } from "../ServerUpdateAction";
import { startMachineUpdate } from "./machineUpdates";
import { MachineUpdates, UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { MachineUpdateRow } from "./updateEverything.logic";
import { setUpdateEverythingRun } from "./updateEverythingRun";

const mocks = vi.hoisted(() => ({
  work: new Map<string, ReadonlyArray<RunningWorkItem>>(),
  availability: new Map<string, ServerUpdateAvailability>(),
}));
vi.mock("~/state/runningWork", () => ({
  runningWorkListsAtom: Atom.family((key: string) =>
    Atom.make(() => key.split("\n").map((id) => mocks.work.get(id) ?? [])),
  ),
}));
const availabilities = Atom.family((key: string) =>
  Atom.make(
    () =>
      new Map(
        key.split("\n").map((id) => [id, mocks.availability.get(id) ?? { status: "available" }]),
      ),
  ),
);
vi.mock("~/state/serverUpdateAvailability", () => ({
  serverUpdateAvailabilitiesAtom: (servers: ReadonlyArray<ServerUpdateTarget>) =>
    availabilities(servers.map(({ environmentId }) => environmentId).join("\n")),
  checkServerUpdateAgain: vi.fn(),
}));

const FROM = "0.1.12-nightly.20261121.kl42-900012.1";
const TO = "0.1.12-nightly.20261121.kl42-900012.2";

function server(label: string, overrides: Partial<MachineUpdateRow> = {}): MachineUpdateRow {
  const environmentId = EnvironmentId.make(label);
  return {
    environmentId,
    label,
    connected: true,
    app: "server",
    currentVersion: FROM,
    targetVersion: TO,
    server: { environmentId, serverLabel: label, selfUpdate: "boot-service", targetVersion: TO },
    providers: [],
    reason: null,
    ...overrides,
  };
}

function setup({
  work = {},
  availability = {},
}: {
  work?: Record<string, ReadonlyArray<RunningWorkItem>>;
  availability?: Record<string, ServerUpdateAvailability>;
} = {}) {
  mocks.work = new Map(Object.entries(work));
  mocks.availability = new Map(Object.entries(availability));
  setUpdateEverythingRun(() => null);
}

const renderView = (
  rows: ReadonlyArray<MachineUpdateRow>,
  onStart: (row: MachineUpdateRow) => void = () => {},
) =>
  render(
    <RegistryContext value={appAtomRegistry}>
      <UpdateEverythingDialog open onOpenChange={() => {}}>
        <MachineUpdates rows={rows} onStart={onStart} />
      </UpdateEverythingDialog>
    </RegistryContext>,
  );

const row = (label: string) => page.getByRole("listitem", { name: label, exact: true });

describe("UpdateEverythingDialog", () => {
  it("updates together only what is known to install, and still offers providers", async () => {
    setup({
      availability: {
        rack: { status: "unpublished" },
        mini: { status: "unpublished" },
        attic: { status: "unverified", canCheck: true },
      },
    });
    const started = vi.fn();
    const mini = server("mini", {
      providers: [{ name: "Codex", currentVersion: "1.0.0", targetVersion: "1.1.0" }],
    });
    await using _screen = await renderView(
      [server("studio"), server("rack"), mini, server("attic")],
      started,
    );

    await expect.element(row("rack").getByText(/no such release is published/)).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Update all includes 2 machines. The update is not available for 2 machines.",
        ),
      )
      .toBeVisible();
    await expect.element(row("attic").getByText("Could not check this release.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Update all" }));
    await userEvent.click(page.getByRole("button", { name: "Update attic" }));
    expect(started.mock.calls.map(([target]) => [target.label, target.server !== null])).toEqual([
      ["studio", true],
      ["mini", false],
      ["attic", true],
    ]);

    // A failure does not bring back a release that is not there.
    const rack = server("rack");
    startMachineUpdate(
      { ...rack, environmentId: rack.environmentId!, fromVersion: FROM },
      {
        restart: async () => ({ status: "failed", message: "no such archive" }),
        hasRunningWork: async () => false,
        seesRunningWork: async () => false,
        whenIdle: async () => {},
      },
    );
    await expect.element(row("rack").getByText("no such archive")).toBeVisible();
    expect(
      row("rack")
        .getByRole("button")
        .elements()
        .map((button) => button.textContent),
    ).toEqual(["Check again", "Dismiss"]);
  });

  it("names the running work and interrupts it only after Force update", async () => {
    setup({
      work: {
        studio: [
          {
            key: "thread",
            kind: "thread",
            title: "Fix login",
            project: "T3",
            provider: "Codex",
            startedAt: null,
            resumes: true,
          },
          {
            key: "terminal",
            kind: "terminal",
            title: "vp run dev",
            project: "T3",
            provider: null,
            startedAt: null,
            resumes: false,
          },
        ],
      },
    });
    const restart = vi.fn(async () => ({ status: "updated" }) as const);
    const studio = server("studio");
    await using _screen = await renderView([studio]);
    await act(() => {
      startMachineUpdate(
        {
          environmentId: studio.environmentId!,
          label: "studio",
          server: studio.server,
          fromVersion: FROM,
          providers: [],
        },
        {
          restart,
          hasRunningWork: async () => true,
          seesRunningWork: async () => true,
          whenIdle: () => new Promise(() => {}),
        },
      );
    });

    const question = page.getByRole("group", { name: "Running work on studio" });
    await expect.element(question.getByText("Fix login")).toBeVisible();
    await expect.element(question.getByText("may continue")).toBeVisible();
    await expect.element(question.getByText("vp run dev")).toBeVisible();
    await expect.element(question.getByText("stops")).toBeVisible();
    await expect.element(page.getByText("0 of 1 updated · 1 needs a decision")).toBeVisible();
    expect(restart).not.toHaveBeenCalled();

    await userEvent.click(question.getByRole("button", { name: "Force update studio" }));
    await vi.waitFor(() => expect(restart).toHaveBeenCalledWith({ force: true }));
  });
});
